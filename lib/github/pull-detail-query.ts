export const PULL_DETAIL_QUERY = `query PullDetail($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    databaseId
    nameWithOwner
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    autoMergeAllowed
    deleteBranchOnMerge
    pullRequest(number: $number) {
      id
      number
      title
      body
      bodyText
      state
      isDraft
      createdAt
      updatedAt
      additions
      deletions
      changedFiles
      headRefName
      baseRefName
      headRefOid
      baseRefOid
      mergeStateStatus
      mergeable
      reviewDecision
      viewerCanUpdateBranch
      isInMergeQueue
      isMergeQueueEnabled
      mergeQueue { id url }
      mergeQueueEntry { id position state estimatedTimeToMerge }
      autoMergeRequest { enabledAt mergeMethod enabledBy { login } }
      author { login avatarUrl }
      labels(first: 100) { totalCount nodes { name color description } }
      reviewRequests(first: 50) {
        totalCount
        pageInfo { hasNextPage }
        nodes {
          requestedReviewer {
            __typename
            ... on User { login avatarUrl name }
            ... on Team { name slug avatarUrl }
            ... on Bot { login avatarUrl }
            ... on Mannequin { login avatarUrl }
          }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              state
              contexts(first: 100) {
                pageInfo { hasNextPage }
                nodes {
                  __typename
                  ... on CheckRun {
                    id
                    databaseId
                    name
                    status
                    conclusion
                    detailsUrl
                    title
                    summary
                    startedAt
                    completedAt
                    checkSuite { app { name slug } }
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                    description
                    createdAt
                  }
                }
              }
            }
          }
        }
      }
      commitList: commits(last: 25) {
        totalCount
        pageInfo { hasPreviousPage hasNextPage }
        nodes {
          commit {
            oid
            abbreviatedOid
            messageHeadline
            committedDate
            url
            additions
            deletions
            changedFilesIfAvailable
            author { name avatarUrl user { login avatarUrl } }
            authors(first: 4) { nodes { name avatarUrl user { login avatarUrl } } }
          }
        }
      }
      issueComments: comments(last: 100) {
        totalCount
        pageInfo { hasPreviousPage hasNextPage }
        nodes {
          id
          fullDatabaseId
          body
          bodyText
          createdAt
          updatedAt
          url
          isMinimized
          authorAssociation
          author { __typename login avatarUrl }
        }
      }
      reviews(last: 50) {
        totalCount
        pageInfo { hasPreviousPage hasNextPage }
        nodes {
          id
          fullDatabaseId
          author { __typename login avatarUrl }
          state
          body
          bodyText
          submittedAt
          url
        }
      }
      reviewThreads(first: 50) {
        totalCount
        pageInfo { hasNextPage }
        nodes {
          id
          isResolved
          isOutdated
          isCollapsed
          resolvedBy { login }
          path
          line
          originalLine
          startLine
          originalStartLine
          diffSide
          startDiffSide
          comments(first: 50) {
            totalCount
            pageInfo { hasNextPage }
            nodes {
              id
              fullDatabaseId
              body
              bodyText
              diffHunk
              createdAt
              updatedAt
              url
              outdated
              author { __typename login avatarUrl }
            }
          }
        }
      }
      files(first: 100) {
        totalCount
        pageInfo { hasNextPage }
        nodes { path viewerViewedState }
      }
    }
  }
}`;
