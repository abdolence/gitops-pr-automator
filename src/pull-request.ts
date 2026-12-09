import { Config, MergeStrategies } from './config.js'
import * as github from '@actions/github'
import { RequestError } from '@octokit/request-error'
import { commitAuthorLogin, FoundChanges, GitCommit } from './changes.js'

type Octokit = ReturnType<typeof github.getOctokit>

interface PullRequestInfo {
  html_url: string
  number: number
  id: number
}

export async function createPullRequest(
  config: Config,
  allRepoChanges: FoundChanges[],
  octokit: Octokit
): Promise<PullRequestInfo> {
  const gitOpsRepo = github.context.repo
  const { data: repoData } = await octokit.rest.repos.get({
    owner: gitOpsRepo.owner,
    repo: gitOpsRepo.repo
  })
  const defaultBranch = repoData.default_branch

  console.info(
    `Default branch for ${gitOpsRepo.owner}/${gitOpsRepo.repo} is ${defaultBranch}`
  )

  const { data: refData } = await octokit.rest.git.getRef({
    owner: gitOpsRepo.owner,
    repo: gitOpsRepo.repo,
    ref: `heads/${defaultBranch}`
  })

  console.info(
    `Default branch ref for '${gitOpsRepo.owner}/${gitOpsRepo.repo}' is '${refData.object.sha}'`
  )

  const prTitle = config.pullRequest.title
  const prSummaryText = await generatePrSummaryText(config, allRepoChanges)

  // Find existing PRs
  const existingPRs = await findExistingPullRequests(config, octokit)

  const leaveOpen = config.pullRequest.leaveOpenOnlyNumberOfPRs
  const prsToClose = leaveOpen !== undefined ? existingPRs.slice(leaveOpen) : []
  if (leaveOpen !== undefined && existingPRs.length > 0) {
    console.info(
      `Found ${existingPRs.length} existing PRs for ${config.id}. Leaving ${leaveOpen} PRs open.`
    )

    for (const closePr of prsToClose) {
      await octokit.rest.pulls.update({
        owner: gitOpsRepo.owner,
        repo: gitOpsRepo.repo,
        pull_number: closePr.number,
        state: 'closed'
      })
      await removeAutomatorBranch(octokit, closePr.head.ref)
    }
  }

  if (existingPRs.length > 0 && !config.pullRequest.alwaysCreateNew) {
    console.info(`Found ${existingPRs.length} existing PRs for ${config.id}`)
    const pullRequest = existingPRs[0]

    await updateBranchFromBase(
      octokit,
      pullRequest.head.ref,
      pullRequest.base.ref
    )

    // Update the PR summary text
    await octokit.rest.pulls.update({
      owner: gitOpsRepo.owner,
      repo: gitOpsRepo.repo,
      pull_number: pullRequest.number,
      body: prSummaryText
    })

    await commitChanges(
      octokit,
      pullRequest.head.ref,
      allRepoChanges,
      pullRequest.head.ref
    )

    return {
      html_url: pullRequest.html_url,
      number: pullRequest.number,
      id: pullRequest.id
    }
  } else {
    if (config.pullRequest.cleanupExistingAutomatorBranches) {
      await removeStaleAutomatorBranches(
        config,
        octokit,
        existingPRs.filter(pr => !prsToClose.includes(pr))
      )
    }

    const newBranchName = automatorBranchName(config.id, new Date())
    const newBranchRef = `refs/heads/${newBranchName}`

    if (config.pullRequest.alwaysCreateNew) {
      console.info(
        `Creating a new PR '${newBranchRef}' because 'alwaysCreateNew' is set to true.`
      )
    } else {
      console.info(
        `No existing PRs found for '${config.id}-*'. Creating a new PR '${newBranchRef}'`
      )
    }

    // Create a new branch
    await octokit.rest.git.createRef({
      owner: gitOpsRepo.owner,
      repo: gitOpsRepo.repo,
      ref: newBranchRef,
      sha: refData.object.sha
    })

    await commitChanges(octokit, newBranchName, allRepoChanges, defaultBranch)

    const response = await octokit.rest.pulls.create({
      owner: gitOpsRepo.owner,
      repo: gitOpsRepo.repo,
      title: prTitle,
      head: newBranchName,
      base: defaultBranch,
      body: prSummaryText
    })

    const pullRequest = response.data

    // Add labels to the PR
    await octokit.rest.issues.addLabels({
      owner: gitOpsRepo.owner,
      repo: gitOpsRepo.repo,
      issue_number: pullRequest.number,
      labels: config.pullRequest.githubLabels
    })

    if (config.pullRequest.enableAutoMerge) {
      await enableAutoMergeOnPR(
        octokit,
        pullRequest.node_id,
        config.pullRequest.enableAutoMerge
      )
    }
    return {
      html_url: pullRequest.html_url,
      number: pullRequest.number,
      id: pullRequest.id
    }
  }
}

/**
 * Merges the base into the pull request branch. When the merge conflicts, the
 * branch is reset to the base head instead: the release file changes are
 * recomputed and committed on top of it afterwards, so nothing on the old
 * branch needs keeping.
 */
async function updateBranchFromBase(
  octokit: Octokit,
  branchName: string,
  baseName: string
): Promise<void> {
  const gitOpsRepo = github.context.repo
  try {
    await octokit.rest.repos.merge({
      owner: gitOpsRepo.owner,
      repo: gitOpsRepo.repo,
      base: branchName,
      head: baseName
    })
  } catch (error) {
    if (!(error instanceof RequestError && error.status === 409)) throw error

    console.warn(
      `Merging '${baseName}' into '${branchName}' conflicts. Resetting '${branchName}' to '${baseName}'.`
    )
    const { data: baseRef } = await octokit.rest.git.getRef({
      owner: gitOpsRepo.owner,
      repo: gitOpsRepo.repo,
      ref: `heads/${baseName}`
    })
    await octokit.rest.git.updateRef({
      owner: gitOpsRepo.owner,
      repo: gitOpsRepo.repo,
      ref: `heads/${branchName}`,
      sha: baseRef.object.sha,
      force: true
    })
  }
}

interface GitHubFileContent {
  name: string
  path: string
  sha: string
  size: number
  url: string
  html_url?: string
  git_url?: string
  download_url?: string
  content?: string
  encoding?: string
}

async function getFileContent(
  octokit: Octokit,
  path: string,
  branchName: string
): Promise<GitHubFileContent | undefined> {
  const gitOpsRepo = github.context.repo
  try {
    const response = await octokit.rest.repos.getContent({
      owner: gitOpsRepo.owner,
      repo: gitOpsRepo.repo,
      path,
      ref: branchName
    })
    return response.data as GitHubFileContent
  } catch (error) {
    if (error instanceof RequestError && error.status === 404) return undefined // File not found
    throw error
  }
}

const BRANCH_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/

/**
 * The name of a branch the configuration creates: its id followed by the
 * timestamp, which keeps the names unique. {@link isAutomatorBranch} reads
 * the name back, so the two change together.
 */
export function automatorBranchName(configId: string, now: Date): string {
  return `${configId}-${now.toISOString().replace(/[:.]/g, '-')}`
}

/**
 * Whether the branch was named by the configuration, see
 * {@link automatorBranchName}. Matching the id prefix alone would also take the
 * branches of a configuration whose id extends this one (`app` and
 * `app-staging`).
 */
export function isAutomatorBranch(
  configId: string,
  branchName: string
): boolean {
  const prefix = `${configId}-`
  return (
    branchName.startsWith(prefix) &&
    BRANCH_TIMESTAMP.test(branchName.slice(prefix.length))
  )
}

/** The open pull requests of the configuration, the newest first. */
async function findExistingPullRequests(config: Config, octokit: Octokit) {
  const gitOpsRepo = github.context.repo

  const pullRequests = await octokit.paginate(octokit.rest.pulls.list, {
    owner: gitOpsRepo.owner,
    repo: gitOpsRepo.repo,
    state: 'open'
  })

  return pullRequests
    .filter(pr => isAutomatorBranch(config.id, pr.head.ref))
    .sort(
      (a, b) =>
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    )
}

interface FileToUpdate {
  gitPath: string
  content: string
  currentVersion: string
}

async function commitChanges(
  octokit: Octokit,
  branchName: string,
  allRepoChanges: FoundChanges[],
  compareBranch: string
): Promise<void> {
  console.info(`Committing changes to branch ${branchName}`)
  const gitOpsRepo = github.context.repo
  const filesToUpdate = new Map<string, FileToUpdate>()

  for (const repoChanges of allRepoChanges) {
    for (const version of repoChanges.repoVersionsToUpdate) {
      const file = version.file
      let fileToUpdate = filesToUpdate.get(file.gitPath)
      if (!fileToUpdate) {
        fileToUpdate = {
          gitPath: file.gitPath,
          content: file.content,
          currentVersion: version.newVersion
        }
        filesToUpdate.set(file.gitPath, fileToUpdate)
      }
      fileToUpdate.content = fileToUpdate.content.replaceAll(
        file.matchedRegex,
        version.newVersion
      )
      if (version.newVersionSha && file.matchedShaRegex) {
        fileToUpdate.content = fileToUpdate.content.replaceAll(
          file.matchedShaRegex,
          version.newVersionSha
        )
      }
    }
  }

  for (const fileToUpdate of filesToUpdate.values()) {
    const existingFileContent = await getFileContent(
      octokit,
      fileToUpdate.gitPath,
      compareBranch
    )

    const fileBase64Content = Buffer.from(fileToUpdate.content).toString(
      'base64'
    )
    if (
      !existingFileContent ||
      fileBase64Content !== existingFileContent?.content?.replace(/\n/g, '')
    ) {
      console.debug(
        `Updating file ${fileToUpdate.gitPath} with new version ${fileToUpdate.currentVersion} with sha ${existingFileContent?.sha} (from ${compareBranch}).`
      )

      await octokit.rest.repos.createOrUpdateFileContents({
        owner: gitOpsRepo.owner,
        repo: gitOpsRepo.repo,
        path: fileToUpdate.gitPath,
        message: `chore(release): Update ${fileToUpdate.gitPath} to ${fileToUpdate.currentVersion}`,
        content: fileBase64Content,
        branch: branchName,
        sha: existingFileContent?.sha
      })
    } else {
      console.debug(
        `File ${fileToUpdate.gitPath} has not changed since last commit`
      )
    }
  }
}

/**
 * Deletes the automator branches that are not the head of a pull request left
 * open: deleting the head branch of an open pull request closes it.
 */
async function removeStaleAutomatorBranches(
  config: Config,
  octokit: Octokit,
  openPullRequests: { head: { ref: string } }[]
): Promise<void> {
  const gitOpsRepo = github.context.repo

  const branches = await octokit.paginate(octokit.rest.repos.listBranches, {
    owner: gitOpsRepo.owner,
    repo: gitOpsRepo.repo
  })

  const openBranchNames = new Set(openPullRequests.map(pr => pr.head.ref))
  const staleBranches = branches.filter(
    branch =>
      isAutomatorBranch(config.id, branch.name) &&
      !openBranchNames.has(branch.name)
  )

  for (const branch of staleBranches) {
    await removeAutomatorBranch(octokit, branch.name)
  }
}

async function removeAutomatorBranch(
  octokit: Octokit,
  branchName: string
): Promise<void> {
  const gitOpsRepo = github.context.repo
  try {
    await octokit.rest.git.deleteRef({
      owner: gitOpsRepo.owner,
      repo: gitOpsRepo.repo,
      ref: `heads/${branchName}`
    })
  } catch (error) {
    console.error(`Failed to delete branch ${branchName}`)
    console.error(error)
  }
}

async function enableAutoMergeOnPR(
  octokit: Octokit,
  pullRequestId: string,
  mergeMethod: MergeStrategies
): Promise<void> {
  try {
    // Enable auto-merge
    await octokit.graphql(
      `
      mutation enableAutoMerge($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!) {
        enablePullRequestAutoMerge(input: {
          pullRequestId: $pullRequestId,
          mergeMethod: $mergeMethod
        }) {
          clientMutationId
        }
      }
    `,
      { pullRequestId: pullRequestId, mergeMethod: mergeMethod.toUpperCase() }
    )

    console.log(`Auto-merge enabled for PR #${pullRequestId}`)
  } catch (error) {
    console.error('Error enabling auto-merge:', error)
    throw error // Or handle the error gracefully
  }
}

async function generatePrSummaryText(
  config: Config,
  allRepoChanges: FoundChanges[]
): Promise<string> {
  let prSummaryText =
    config.pullRequest.pullRequestComment || 'GitOps Automator PR Summary'
  prSummaryText += '\n\n'

  for (const repoChanges of allRepoChanges) {
    prSummaryText += '\n\n --- \n\n'
    let repoName = repoChanges.sourceRepo.repo.split('/')[1]
    if (config.pullRequest.includeGitHubOwnerInDescription) {
      repoName = repoChanges.sourceRepo.repo
    }
    prSummaryText += `## ${repoName}\n\n`
    prSummaryText += `### Versions update:\n\n`

    prSummaryText += `| File | Current Version | New Version |\n`
    prSummaryText += `| ------- | ----- | ----- |\n`
    for (const version of repoChanges.repoVersionsToUpdate) {
      const sourceRepo = repoChanges.sourceRepo.repo
      const current = versionCell(
        version.existingVersion,
        version.existingVersionSha,
        sourceRepo
      )
      const next = versionCell(
        version.newVersion,
        version.newVersionSha,
        sourceRepo
      )
      prSummaryText += `| ${version.file.gitPath} | ${current} | ${next} |\n`
    }

    if (!config.pullRequest.commitHistory?.disable) {
      prSummaryText += `\n\n### :memo: Changes:\n`
      for (const commit of repoChanges.commits) {
        prSummaryText += formatCommitLine(commit, repoChanges)
      }
    }
  }
  return prSummaryText
}

const FULL_COMMIT_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/i

function versionCell(
  version: string,
  sha: string | undefined,
  sourceRepo: string
): string {
  const label = FULL_COMMIT_SHA.test(version) ? version.slice(0, 8) : version
  return sha
    ? `[\`${label}\`](https://github.com/${sourceRepo}/commits/${sha})`
    : `\`${label}\``
}

/** A Markdown list item for a commit, ending with a newline. */
export function formatCommitLine(
  commit: GitCommit,
  repoChanges: FoundChanges
): string {
  const shortMessage = resolveAllPrRefs(
    commit.commit.message.split('\n')[0],
    repoChanges
  )
  const login = commitAuthorLogin(commit)
  return `- [\`${commit.sha.slice(0, 8)}\`](${commit.html_url}) ${shortMessage}${login ? ` by @${login}` : ''}\n`
}

// Resolve all PR references in a string to their full URLs
function resolveAllPrRefs(message: string, repoChanges: FoundChanges) {
  const prRefs = message.match(/#[0-9]+/g)
  if (!prRefs) return message
  for (const prRef of prRefs) {
    const prNumber = parseInt(prRef.substring(1))
    message = message.replace(
      prRef,
      `https://github.com/${repoChanges.sourceRepo.repo}/pull/${prNumber}`
    )
  }
  return message
}
