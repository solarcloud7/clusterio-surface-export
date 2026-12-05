# requires: git with a fetchable origin remote; without -Base, an installed and authenticated gh that can reach GitHub
#           for the current branch's open pull request (its base is used; with no pull request or a merged or closed
#           one, the base is main)
# produces: git fetch --prune origin (stale remote-tracking refs are deleted), then the base and where it came from,
#           HEAD, local and origin base commits, merge base, whether the plugin package-lock.json differs, and the
#           commits and diff stat against origin/<base>; exit 0 when origin/<base> is an ancestor of HEAD, 1 when it is
#           not, 2 on a git error, a base missing on origin or a failed package-lock.json diff, 3 when gh is missing,
#           fails for any reason other than "no pull requests found for branch", or exits 0 without JSON naming a pull
#           request's number and state (and base, when open) (rerun with -Base)
# does not: rebase, merge or push, judge which listed files are unrelated to the change, look at uncommitted work, or
#           call gh when -Base is given
[CmdletBinding()]
param([string]$Base)

$ErrorActionPreference = 'Stop'

function Invoke-GitCapture {
    param([Parameter(Mandatory)][string[]]$Arguments)

    $output = & git @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "git $($Arguments -join ' ') failed:`n$($output -join "`n")"
    }
    return ($output -join "`n").Trim()
}

function Resolve-OptionalCommit {
    param(
        [Parameter(Mandatory)][string]$Repository,
        [Parameter(Mandatory)][string]$Ref
    )

    # Deliberately quiet: this is an EXISTENCE PROBE. A missing ref is the question being asked,
    $output = & git -C $Repository rev-parse --verify --quiet "$Ref^{commit}" 2>$null
    if ($LASTEXITCODE -eq 0) {
        return ($output -join "`n").Trim()
    }
    return '<missing>'
}

function Resolve-PullRequestBase {
    # Deliberately quiet: existence probe for the GitHub CLI; without it the pull request is unknown and the caller stops.
    if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { return $null, 'gh is not installed' }
    $output = & gh pr view --json 'number,baseRefName,state' 2>&1
    $ghExit = $LASTEXITCODE
    $text = ($output -join ' ').Trim()
    if ($ghExit -ne 0) {
        if ($text -match '^no pull requests found for branch ') { return 'main', "default; gh found no pull request for this branch: $text" }
        return $null, "gh pr view failed with exit ${ghExit}: $(if ($text) { $text } else { '(no output)' })"
    }
    $json = (@($output | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] }) -join "`n").Trim()
    $shown = if ($json) { $json } else { '(no output)' }
    try { $pullRequest = $json | ConvertFrom-Json }
    catch { return $null, "gh pr view exited 0 with output that is not JSON ($($_.Exception.Message)): $shown" }
    if ($pullRequest -isnot [pscustomobject] -or -not $pullRequest.state -or $null -eq $pullRequest.number -or
        ($pullRequest.state -eq 'OPEN' -and -not $pullRequest.baseRefName)) {
        return $null, "gh pr view exited 0 without a pull request number, state and open base: $shown"
    }
    if ($pullRequest.state -ne 'OPEN') { return 'main', "default; pull request #$($pullRequest.number) is $($pullRequest.state)" }
    return $pullRequest.baseRefName, "pull request #$($pullRequest.number)"
}

try {
    $repository = Invoke-GitCapture @('rev-parse', '--show-toplevel')
    Invoke-GitCapture @('-C', $repository, 'fetch', '--prune', 'origin') | Out-Null

    $baseSource = 'given with -Base'
    if (-not $Base) {
        $Base, $baseSource = Resolve-PullRequestBase
        if (-not $Base) {
            [Console]::Error.WriteLine("Scope check: ERROR - could not ask GitHub ($baseSource), so this branch's pull request base is unknown. Pass -Base <branch> to compare with a known base without asking GitHub.")
            exit 3
        }
    }
    $Base = $Base -replace '^origin/', ''
    $originBase = "origin/$Base"

    $head = Invoke-GitCapture @('-C', $repository, 'rev-parse', 'HEAD')
    $localCommit = Resolve-OptionalCommit -Repository $repository -Ref $Base
    $originCommit = Resolve-OptionalCommit -Repository $repository -Ref $originBase
    if ($originCommit -eq '<missing>') {
        throw "$originBase is missing after git fetch --prune origin"
    }
    $mergeBase = Invoke-GitCapture @('-C', $repository, 'merge-base', $originBase, 'HEAD')

    $commits = Invoke-GitCapture @('-C', $repository, 'log', '--oneline', "$originBase..HEAD")
    if (-not $commits) { $commits = '(none)' }
    $diffStat = Invoke-GitCapture @('-C', $repository, 'diff', '--stat', "$originBase...HEAD")
    if (-not $diffStat) { $diffStat = '(no changes)' }

    $lockPath = 'docker/seed-data/external_plugins/surface_export/package-lock.json'
    & git -C $repository diff --quiet "$originBase...HEAD" -- $lockPath
    $lockExit = $LASTEXITCODE
    if ($lockExit -gt 1) {
        throw 'git diff could not determine package-lock.json scope'
    }
    $lockDiffers = if ($lockExit -eq 1) { 'YES' } else { 'no' }

    Write-Output "Repository:    $repository"
    Write-Output "Base:          $originBase ($baseSource)"
    Write-Output "HEAD:          $head"
    Write-Output ('{0,-14} {1}' -f "Local ${Base}:", $localCommit)
    Write-Output ('{0,-14} {1}' -f "Origin ${Base}:", $originCommit)
    Write-Output "Merge base:    $mergeBase"
    Write-Output "package-lock.json differs: $lockDiffers"
    Write-Output ''
    Write-Output "Commits in $originBase..HEAD:"
    Write-Output $commits
    Write-Output ''
    Write-Output "Diff stat for $originBase...HEAD:"
    Write-Output $diffStat

    & git -C $repository merge-base --is-ancestor $originBase HEAD
    if ($LASTEXITCODE -eq 1) {
        [Console]::Error.WriteLine("Scope check: FAIL - $originBase is not an ancestor of HEAD. Rebase or merge the freshly fetched base before opening the PR.")
        exit 1
    }
    if ($LASTEXITCODE -ne 0) {
        throw "git merge-base --is-ancestor $originBase HEAD failed unexpectedly"
    }

    Write-Output ''
    Write-Output "Scope check: PASS - $originBase is an ancestor of HEAD."
    exit 0
} catch {
    [Console]::Error.WriteLine("Scope check: ERROR - $($_.Exception.Message)")
    exit 2
}
