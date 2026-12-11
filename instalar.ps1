# Instala la app en la computadora del plantel que hará de servidor. Se abre con doble clic en instalar.cmd.
# Se puede volver a correr: conserva la base, el .env y las cuentas, y solo completa lo que falte.
# Los trabajadores no instalan nada: entran con el navegador.
$ErrorActionPreference = 'Stop'
$Carpeta = $PSScriptRoot
$Base = 'ConalepPagos'

function Write-Paso($texto) { Write-Host "`n== $texto" -ForegroundColor Cyan }

function New-Secreto($largo) {
    $letras = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
    $bytes = New-Object byte[] $largo
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    -join ($bytes | ForEach-Object { $letras[$_ % $letras.Length] })
}

function Install-Programa($id, $nombre, $pagina) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        throw "Falta $nombre. Descárgalo de $pagina, instálalo y vuelve a abrir instalar.cmd."
    }
    Write-Host "Instalando $nombre (necesita internet y puede tardar varios minutos)..."
    winget install --id $id -e --accept-source-agreements --accept-package-agreements
    if ($LASTEXITCODE -ne 0) { throw "No se pudo instalar $nombre. Descárgalo de $pagina, instálalo y vuelve a abrir instalar.cmd." }
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}

# La instancia SQLEXPRESS si existe; si no, la primera que haya.
function Get-Instancia {
    $clave = 'HKLM:\SOFTWARE\Microsoft\Microsoft SQL Server\Instance Names\SQL'
    if (-not (Test-Path $clave)) { return $null }
    $todas = (Get-Item $clave).Property
    if (-not $todas) { return $null }
    $nombre = if ($todas -contains 'SQLEXPRESS') { 'SQLEXPRESS' } else { @($todas)[0] }
    $porDefecto = $nombre -eq 'MSSQLSERVER'
    @{
        Servidor = if ($porDefecto) { 'localhost' } else { "localhost\$nombre" }
        Servicio = if ($porDefecto) { 'MSSQLSERVER' } else { "MSSQL`$$nombre" }
        Registro = "HKLM:\SOFTWARE\Microsoft\Microsoft SQL Server\$((Get-ItemProperty $clave).$nombre)\MSSQLServer"
    }
}

# La app entra con usuario y contraseña (modo mixto) y por TCP. Devuelve el puerto.
function Enable-AccesoApp($instancia) {
    $tcp = "$($instancia.Registro)\SuperSocketNetLib\Tcp"
    $puerto = (Get-ItemProperty "$tcp\IPAll").TcpPort
    $cambios = $false
    if ((Get-ItemProperty $instancia.Registro).LoginMode -ne 2) {
        Set-ItemProperty $instancia.Registro LoginMode 2
        $cambios = $true
    }
    if ((Get-ItemProperty $tcp).Enabled -ne 1 -or -not $puerto) {
        if (-not $puerto) { $puerto = '1433' }
        Set-ItemProperty $tcp Enabled 1
        Set-ItemProperty "$tcp\IPAll" TcpPort $puerto
        Set-ItemProperty "$tcp\IPAll" TcpDynamicPorts ''
        $cambios = $true
    }
    Set-Service $instancia.Servicio -StartupType Automatic
    if ($cambios) { Restart-Service $instancia.Servicio -Force }
    Start-Service $instancia.Servicio
    ($puerto -split ',')[0]
}

function Open-Sql($servidor) {
    $conexion = New-Object Data.SqlClient.SqlConnection "Server=$servidor;Database=master;Integrated Security=True"
    $conexion.Open()
    $conexion
}

function Get-Valor($servidor, $consulta) {
    $conexion = Open-Sql $servidor
    try {
        $orden = $conexion.CreateCommand()
        $orden.CommandText = $consulta
        $orden.ExecuteScalar()
    } finally { $conexion.Dispose() }
}

# Ejecuta un script de sql\ como SSMS: por partes separadas con GO y con la misma conexión.
function Invoke-Script($servidor, $archivo, $base, $contrasena) {
    $texto = (Get-Content $archivo -Raw -Encoding UTF8) -replace '\bConalepPagos\b', $base
    if ($contrasena) {
        $marca = "@contrasena NVARCHAR(128) = N''"
        if (-not $texto.Contains($marca)) { throw "No se encontró dónde poner la contraseña en $archivo." }
        $texto = $texto.Replace($marca, "@contrasena NVARCHAR(128) = N'$contrasena'")
    }
    $conexion = Open-Sql $servidor
    try {
        foreach ($parte in ($texto -split '(?im)^[ \t]*GO[ \t]*\r?$')) {
            if (-not $parte.Trim()) { continue }
            $orden = $conexion.CreateCommand()
            $orden.CommandText = $parte
            $orden.CommandTimeout = 300
            [void]$orden.ExecuteNonQuery()
        }
    } catch {
        throw "Falló el script $(Split-Path $archivo -Leaf): $($_.Exception.Message)"
    } finally { $conexion.Dispose() }
}

# Crea la base si no existe y la pone al día. Con contraseña, además crea (o cambia) la cuenta app_conalep.
function Update-Base($servidor, $base, $carpetaSql, $contrasena) {
    if (-not ((Get-Valor $servidor "SELECT DB_ID('$base')") -is [ValueType])) {
        Invoke-Script $servidor (Join-Path $carpetaSql '01-crear-base.sql') $base
    }
    Invoke-Script $servidor (Join-Path $carpetaSql '02-usuario-app.sql') $base $contrasena
    Get-ChildItem $carpetaSql -Filter '*.sql' | Where-Object { $_.Name -match '^(\d\d)-' -and [int]$Matches[1] -ge 3 } |
        Sort-Object Name | ForEach-Object { Invoke-Script $servidor $_.FullName $base }
}

# ¿El .env que ya existe sirve en esta computadora? (Uno copiado de otra no sirve.)
function Test-Env {
    if (-not (Test-Path (Join-Path $Carpeta '.env'))) { return $false }
    node -e "require('./db').poolPromise.then(()=>process.exit(0),()=>process.exit(1))" | Out-Host
    $LASTEXITCODE -eq 0
}

function New-Administrador($servidor) {
    if ((Get-Valor $servidor "SELECT COUNT(*) FROM $Base.dbo.usuarios WHERE rol = 'admin' AND activo = 1") -gt 0) {
        Write-Host 'Ya hay un administrador.'
        return
    }
    Write-Host 'Crea la cuenta del administrador. Usuario: de 3 a 50 letras o números. Contraseña: mínimo 8 caracteres.'
    while ($true) {
        $usuario = Read-Host 'Usuario'
        $una = Read-Host 'Contraseña' -AsSecureString
        $otra = Read-Host 'Repite la contraseña' -AsSecureString
        $texto = (New-Object Net.NetworkCredential('', $una)).Password
        if ($texto -cne (New-Object Net.NetworkCredential('', $otra)).Password) { Write-Host 'No coinciden.'; continue }
        # La contraseña pasa por una variable de entorno: así no se altera si lleva comillas o espacios.
        $env:CONTRASENA_NUEVA = $texto
        node crear-usuario.js $usuario - admin
        $env:CONTRASENA_NUEVA = $null
        if ($LASTEXITCODE -eq 0) { return }
    }
}

function Install-App {
    $admin = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $admin.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Se necesita permiso de administrador. Abre instalar.cmd y acepta la ventana de Windows.'
    }
    Set-Location $Carpeta

    Write-Paso '1 de 6. Node.js'
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Install-Programa 'OpenJS.NodeJS.LTS' 'Node.js' 'https://nodejs.org'
    }
    Write-Host "Node.js $(node --version)"

    Write-Paso '2 de 6. SQL Server'
    $instancia = Get-Instancia
    if (-not $instancia) {
        Install-Programa 'Microsoft.SQLServer.2022.Express' 'SQL Server Express' 'https://www.microsoft.com/sql-server/sql-server-downloads'
        $instancia = Get-Instancia
        if (-not $instancia) { throw 'SQL Server no quedó instalado. Reinicia la computadora y vuelve a abrir instalar.cmd.' }
    }
    $puertoSql = Enable-AccesoApp $instancia
    Write-Host "SQL Server listo ($($instancia.Servidor))."

    Write-Paso '3 de 6. Librerías de la app'
    cmd /c "npm ls --omit=dev >nul 2>&1"
    if ($LASTEXITCODE -ne 0) {
        npm.cmd install --no-fund --no-audit
        if ($LASTEXITCODE -ne 0) { throw 'No se pudieron instalar las librerías. Revisa la conexión a internet.' }
    }
    Write-Host 'Completas.'

    Write-Paso '4 de 6. Base de datos'
    if (Test-Env) {
        Update-Base $instancia.Servidor $Base (Join-Path $Carpeta 'sql')
        Write-Host 'Se conservó la configuración (.env) y la base quedó al día.'
    } else {
        if (Test-Path .env) {
            $anterior = ".env.anterior-$(Get-Date -Format yyyyMMddHHmmss)"
            Rename-Item .env $anterior
            Write-Host "El .env que había no funciona en esta computadora: se guardó como $anterior."
        }
        $clave = New-Secreto 24
        Update-Base $instancia.Servidor $Base (Join-Path $Carpeta 'sql') $clave
        # La carpeta de respaldos tiene que poder escribirla la cuenta del servicio de SQL Server.
        $respaldos = 'C:\RespaldosConalep'
        New-Item -ItemType Directory -Force $respaldos | Out-Null
        $cuenta = (Get-CimInstance Win32_Service -Filter "Name='$($instancia.Servicio)'").StartName
        icacls $respaldos /grant "${cuenta}:(OI)(CI)M" | Out-Null
        $lineas = 'DB_USER=app_conalep', "DB_PASSWORD=$clave", 'DB_SERVER=localhost', "DB_PORT=$puertoSql",
            "DB_NAME=$Base", "JWT_SECRET=$(New-Secreto 64)", 'PORT=3000', "BACKUP_DIR=$respaldos"
        [IO.File]::WriteAllLines((Join-Path $Carpeta '.env'), [string[]]$lineas)
        if (-not (Test-Env)) { throw 'La app no pudo conectarse a la base de datos. El motivo aparece arriba o al ejecutar npm start.' }
        Write-Host 'Base y configuración creadas.'
    }

    Write-Paso '5 de 6. Administrador'
    New-Administrador $instancia.Servidor

    Write-Paso '6 de 6. Arranque automático'
    if (Get-Service 'conalepapp.exe' -ErrorAction SilentlyContinue) {
        node servicio.js reiniciar
    } else {
        # Restos de una instalación copiada de otra computadora.
        if (Test-Path daemon) { Remove-Item daemon -Recurse -Force }
        node servicio.js instalar
    }
    if ($LASTEXITCODE -ne 0) { throw 'El servicio no quedó funcionando (ver el mensaje de arriba).' }
    powercfg /change standby-timeout-ac 0   # el servidor no debe suspenderse mientras esté conectado a la corriente

    $puerto = 3000
    if ((Get-Content .env -Raw) -match '(?m)^\s*PORT\s*=\s*(\d+)') { $puerto = $Matches[1] }
    $direccion = "http://$($env:COMPUTERNAME):$puerto"
    [IO.File]::WriteAllLines((Join-Path $Carpeta 'Conalep.url'), [string[]]('[InternetShortcut]', "URL=$direccion"))

    Write-Host "`nListo." -ForegroundColor Green
    Write-Host "Dirección para los trabajadores: $direccion"
    Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notmatch '^(127|169\.254)\.' } |
        ForEach-Object { Write-Host "Si ese nombre no abre en algún equipo: http://$($_.IPAddress):$puerto" }
    Write-Host 'En la carpeta de la app quedó el acceso directo Conalep.url: cópialo al escritorio de cada trabajador.'
}

try { Install-App }
catch {
    Write-Host "`nNo se terminó la instalación: $($_.Exception.Message)" -ForegroundColor Red
}
Read-Host "`nPresiona Enter para cerrar"
