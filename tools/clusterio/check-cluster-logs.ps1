# requires: node, Docker and the surface-export-controller and host containers
# produces: read-cluster-logs.mjs's newest -Grep matches (up to -Lines per source) from the controller and host logs, each
#           host's Factorio log tail and the instance list; an error when any source could not be read
# does not: search more than -ScanLines raw lines of each log file, read another cluster's containers, or change cluster state
param(
    [string]$Grep = 'error|transfer|import|export|validation',
    [ValidateRange(1, 200)][int]$Lines = 30,
    [ValidateRange(200, 100000)][int]$ScanLines = 20000
)
node "$PSScriptRoot/read-cluster-logs.mjs" $Grep $Lines $ScanLines
if ($LASTEXITCODE -ne 0) { throw 'Some cluster log sources could not be read. See the bounded diagnostics above.' }
