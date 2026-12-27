@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0"
set "RK_URL=http://127.0.0.1:8765/"
where py >nul 2>&1
if not errorlevel 1 (
    py -3 -c "import http.server" >nul 2>&1
    if not errorlevel 1 goto py_server
)
where python >nul 2>&1
if not errorlevel 1 (
    python -c "import http.server" >nul 2>&1
    if not errorlevel 1 goto python_server
)
where node >nul 2>&1
if not errorlevel 1 goto node_server
echo Python 3 or Node.js is required.
pause
exit /b 1

:py_server
call :open_when_ready
py -3 -m http.server 8765 --bind 127.0.0.1
goto stopped

:python_server
call :open_when_ready
python -m http.server 8765 --bind 127.0.0.1
goto stopped

:node_server
call :open_when_ready
node -e "const http=require('node:http'),fs=require('node:fs');http.createServer((req,res)=>{if((req.url!=='/'&&req.url!=='/index.html')||(req.method!=='GET'&&req.method!=='HEAD')){res.writeHead(404).end();return;}res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});if(req.method==='HEAD')res.end();else fs.createReadStream('index.html').pipe(res);}).listen(8765,'127.0.0.1',()=>console.log(process.env.RK_URL));"
goto stopped

:open_when_ready
echo Keyboard Studio  %RK_URL%
echo Keep this window open. Press Ctrl+C to stop.
if defined RK_R75_NO_OPEN exit /b
start "" /b powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$url=$env:RK_URL; $http=New-Object Net.WebClient; $http.Proxy=$null; $roots=@($env:ProgramFiles,[Environment]::GetEnvironmentVariable('ProgramFiles(x86)'),$env:LOCALAPPDATA); for($attempt=0;$attempt -lt 30;$attempt++){try{if($http.DownloadString($url) -match 'keyboard-webhid-local-studio'){$chrome=$roots | Where-Object {$_} | ForEach-Object {Join-Path $_ 'Google\Chrome\Application\chrome.exe'} | Where-Object {Test-Path -LiteralPath $_} | Select-Object -First 1; if($chrome){Start-Process -FilePath $chrome -ArgumentList $url -WindowStyle Normal}else{Start-Process $url}; exit}}catch{}; Start-Sleep -Milliseconds 300}"
exit /b

:stopped
set "RK_EXIT=%ERRORLEVEL%"
if not "%RK_EXIT%"=="0" echo Server could not start. Check whether port 8765 is already in use.
if not "%RK_EXIT%"=="0" if not defined RK_R75_NO_OPEN pause
exit /b %RK_EXIT%
