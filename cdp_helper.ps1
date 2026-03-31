param(
  [Parameter(Mandatory = $true)]
  [string]$Action,

  [string]$JsonBase64
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

function Read-Params {
  if ([string]::IsNullOrWhiteSpace($JsonBase64)) {
    return @{}
  }

  $json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($JsonBase64))
  if ([string]::IsNullOrWhiteSpace($json)) {
    return @{}
  }

  return ($json | ConvertFrom-Json)
}

function Invoke-JsonGet {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Url
  )

  $response = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec 10
  return ($response.Content | ConvertFrom-Json)
}

function Normalize-String {
  param([object]$Value)

  if ($null -eq $Value) {
    return ""
  }

  return [string]$Value
}

function Get-Tabs {
  $tabs = Invoke-JsonGet "http://127.0.0.1:9222/json/list"
  if ($tabs -is [System.Array]) {
    return $tabs
  }

  return @($tabs)
}

function Select-Tab {
  param([pscustomobject]$Params)

  $tabs = Get-Tabs
  $matches = @($tabs | Where-Object {
      $typeOk = $true
      if ($Params.type) {
        $typeOk = (Normalize-String $_.type) -eq (Normalize-String $Params.type)
      }

      $urlOk = $true
      if ($Params.urlPattern) {
        $urlOk = (Normalize-String $_.url) -like "*$($Params.urlPattern)*"
      }

      $titleOk = $true
      if ($Params.titlePattern) {
        $titleOk = (Normalize-String $_.title) -like "*$($Params.titlePattern)*"
      }

      return $typeOk -and $urlOk -and $titleOk
    })

  if ($matches.Count -gt 0) {
    return $matches[0]
  }

  return $null
}

function Open-CdpSocket {
  param(
    [Parameter(Mandatory = $true)]
    [string]$WebSocketUrl
  )

  $socket = [System.Net.WebSockets.ClientWebSocket]::new()
  $socket.Options.KeepAliveInterval = [TimeSpan]::FromSeconds(30)
  $uri = [System.Uri]::new($WebSocketUrl)
  [void]$socket.ConnectAsync($uri, [Threading.CancellationToken]::None).GetAwaiter().GetResult()
  return $socket
}

function Receive-CdpMessage {
  param(
    [Parameter(Mandatory = $true)]
    [System.Net.WebSockets.ClientWebSocket]$Socket,

    [int]$TimeoutMs = 15000
  )

  $buffer = New-Object byte[] 32768
  $stream = New-Object System.IO.MemoryStream
  $segment = [ArraySegment[byte]]::new($buffer)
  $cts = [Threading.CancellationTokenSource]::new()
  $cts.CancelAfter($TimeoutMs)

  try {
    while ($true) {
      $result = $Socket.ReceiveAsync($segment, $cts.Token).GetAwaiter().GetResult()
      if ($result.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) {
        return $null
      }

      $stream.Write($buffer, 0, $result.Count)
      if ($result.EndOfMessage) {
        break
      }
    }
  } finally {
    $cts.Dispose()
  }

  $bytes = $stream.ToArray()
  $stream.Dispose()
  return [System.Text.Encoding]::UTF8.GetString($bytes)
}

function Send-CdpCommand {
  param(
    [Parameter(Mandatory = $true)]
    [System.Net.WebSockets.ClientWebSocket]$Socket,

    [Parameter(Mandatory = $true)]
    [int]$Id,

    [Parameter(Mandatory = $true)]
    [string]$Method,

    [object]$CommandParams = @{},

    [int]$TimeoutMs = 15000
  )

  $payload = @{
    id     = $Id
    method = $Method
    params = $CommandParams
  } | ConvertTo-Json -Depth 100 -Compress

  $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
  $segment = [ArraySegment[byte]]::new($bytes)
  $Socket.SendAsync(
    $segment,
    [System.Net.WebSockets.WebSocketMessageType]::Text,
    $true,
    [Threading.CancellationToken]::None
  ).GetAwaiter().GetResult()

  while ($true) {
    $message = Receive-CdpMessage -Socket $Socket -TimeoutMs $TimeoutMs
    if ([string]::IsNullOrWhiteSpace($message)) {
      continue
    }

    $parsed = $message | ConvertFrom-Json
    if ($parsed.id -eq $Id) {
      return $parsed
    }
  }
}

function Close-CdpSocket {
  param([System.Net.WebSockets.ClientWebSocket]$Socket)

  if ($null -eq $Socket) {
    return
  }

  try {
    if ($Socket.State -eq [System.Net.WebSockets.WebSocketState]::Open) {
      $Socket.CloseAsync(
        [System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure,
        "bye",
        [Threading.CancellationToken]::None
      ).GetAwaiter().GetResult() | Out-Null
    }
  } catch {
  } finally {
    $Socket.Dispose()
  }
}

function Invoke-TabEvaluate {
  param(
    [Parameter(Mandatory = $true)]
    [pscustomobject]$Tab,

    [Parameter(Mandatory = $true)]
    [string]$Expression,

    [int]$TimeoutMs = 20000
  )

  $socket = Open-CdpSocket -WebSocketUrl $Tab.webSocketDebuggerUrl
  try {
    $null = Send-CdpCommand -Socket $socket -Id 1 -Method "Runtime.enable" -TimeoutMs $TimeoutMs
    $response = Send-CdpCommand -Socket $socket -Id 2 -Method "Runtime.evaluate" -CommandParams @{
      expression            = $Expression
      returnByValue         = $true
      awaitPromise          = $true
      userGesture           = $true
      allowUnsafeEvalBlockedByCSP = $true
    } -TimeoutMs $TimeoutMs

    return $response
  } finally {
    Close-CdpSocket -Socket $socket
  }
}

function Invoke-TabNavigate {
  param(
    [Parameter(Mandatory = $true)]
    [pscustomobject]$Tab,

    [Parameter(Mandatory = $true)]
    [string]$Url,

    [int]$WaitMs = 1500
  )

  $socket = Open-CdpSocket -WebSocketUrl $Tab.webSocketDebuggerUrl
  try {
    $null = Send-CdpCommand -Socket $socket -Id 1 -Method "Page.enable"
    $null = Send-CdpCommand -Socket $socket -Id 2 -Method "Runtime.enable"
    $nav = Send-CdpCommand -Socket $socket -Id 3 -Method "Page.navigate" -CommandParams @{ url = $Url }
    Start-Sleep -Milliseconds $WaitMs
    $eval = Send-CdpCommand -Socket $socket -Id 4 -Method "Runtime.evaluate" -CommandParams @{
      expression    = "({ title: document.title, url: location.href, readyState: document.readyState })"
      returnByValue = $true
      awaitPromise  = $true
      userGesture   = $true
    }

    return @{
      navigation = $nav
      page       = $eval.result.result.value
    }
  } finally {
    Close-CdpSocket -Socket $socket
  }
}

try {
  $params = Read-Params

  switch ($Action) {
    "session_info" {
      $result = @{
        version = Invoke-JsonGet "http://127.0.0.1:9222/json/version"
        tabs    = Get-Tabs
      }
      $result | ConvertTo-Json -Depth 100
      exit 0
    }
    "list_tabs" {
      (Get-Tabs | ConvertTo-Json -Depth 100)
      exit 0
    }
    "evaluate" {
      $tab = Select-Tab -Params $params
      if ($null -eq $tab) {
        throw "No matching tab found."
      }

      $timeoutMs = 20000
      if ($null -ne $params.timeoutMs) {
        $timeoutMs = [int]$params.timeoutMs
      }

      $result = Invoke-TabEvaluate -Tab $tab -Expression $params.expression -TimeoutMs $timeoutMs
      @{
        tab    = $tab
        result = $result
      } | ConvertTo-Json -Depth 100
      exit 0
    }
    "navigate" {
      $tab = Select-Tab -Params $params
      if ($null -eq $tab) {
        throw "No matching tab found."
      }

      $waitMs = 1500
      if ($null -ne $params.waitMs) {
        $waitMs = [int]$params.waitMs
      }

      $result = Invoke-TabNavigate -Tab $tab -Url $params.url -WaitMs $waitMs
      @{
        tab    = $tab
        result = $result
      } | ConvertTo-Json -Depth 100
      exit 0
    }
    default {
      throw "Unsupported action: $Action"
    }
  }
} catch {
  @{
    error = $_.Exception.Message
    action = $Action
  } | ConvertTo-Json -Depth 20
  exit 1
}
