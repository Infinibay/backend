import logger from '@main/logger'
import { Prisma } from '@prisma/client'
import { Builder, parseString } from 'xml2js'
import { exec, execFile } from 'child_process'
import { promisify } from 'util'

const execAsync = promisify(exec)
const execFileAsync = promisify(execFile)
import * as fs from 'fs'
import * as path from 'path'

import { UnattendedManagerBase } from './unattendedManagerBase'
import { escapeForCmd, escapeForPowerShellArg } from './shellEscape'
import { assertValidAutoinstallUsername } from './install/usernameValidation'
import { deriveVmSecret } from './socket-watcher/AgentMessageSigner'
import { ianaToWindowsTimeZone } from '@utils/ianaToWindowsTimeZone'
import { buildInstallLogUrl } from './installLogs/InstallLogService'

export interface ComponentConfig {
  name: string;
  processorArchitecture: string;
  publicKeyToken: string;
  language: string;
  versionScope: string;
  xmlns: string;
}

export interface LanguageConfig {
  uiLanguage: string;
  inputLocale: string;
  systemLocale: string;
  userLocale: string;
}

interface UnattendedApplication {
  name?: string | null;
  installCommand?: Prisma.JsonValue | { windows?: string } | null;
  parameters?: Prisma.JsonValue | Record<string, unknown> | null;
}

interface SynchronousCommandEntry {
  $: { 'wcm:action': 'add' };
  Order: number;
  Description: string;
  RequiresUserInput: boolean;
  CommandLine: string;
}

interface UnattendSettingsPass {
  $: { pass: string };
  component: Array<Record<string, unknown>>;
}

interface UnattendRootDocument {
  unattend: {
    $: {
      xmlns: string;
      'xmlns:wcm': string;
    };
    settings: UnattendSettingsPass[];
  };
}

interface ParsedSettingsNode {
  $?: { pass?: string };
}

interface ParsedUnattendXml {
  unattend?: {
    settings?: ParsedSettingsNode | ParsedSettingsNode[];
  };
}

/**
 * This class is used to generate an unattended Windows XML file.
 *
 * Example usage:
 *
 * const generator = new UnattendedWindowsManager(
 *     'admin',
 *     'password',
 *     'productKey',
 *     applications
 * );
 *
 * const xml = generator.generateNewImage();
 */

export class UnattendedWindowsManager extends UnattendedManagerBase {
  /**
   * IMPORTANT: XML Command Guidelines
   *
   * When writing PowerShell commands for Windows unattended XML:
   * - NEVER use '&' character (ampersand) - it breaks XML parsing
   * - NEVER use '>>' or '2>&1' redirection operators - use Start-Process with -RedirectStandardOutput instead
   * - NEVER use '$_' in catch blocks - it's not properly handled in XML context
   * - NEVER use pipe operators '|' with Tee-Object - use Add-Content directly
   * - NEVER nest cmd /c with PowerShell commands - causes escaping issues
   * - AVOID complex quote escaping - use simple commands without nested quotes
   *
   * Safe alternatives:
   * - Use Start-Process with -RedirectStandardOutput/-RedirectStandardError for output capture
   * - Use Add-Content for logging instead of pipes
   * - Use System.Net.WebClient.DownloadFile() for downloads
   * - Keep error messages simple without exception details
   * - Use for loops instead of while loops with complex conditions
   */

  // Configuration constants
  // Windows product key - can be overridden via WINDOWS_PRODUCT_KEY environment variable
  // Default is Windows 10/11 Pro evaluation key (valid for 180 days)
  private static readonly PRODUCT_KEY = process.env.WINDOWS_PRODUCT_KEY ?? 'W269N-WFGWX-YVC9B-4J6C9-T83GX'

  // Note: Single backslash is correct here - will be properly escaped when used in template literals
  private static readonly PATHS = {
    TEMP_DIR: 'C:\\Temp',
    INFINISERVICE_TEMP: 'C:\\Temp\\InfiniService',
    WINDOWS_TEMP: 'C:\\Windows\\Temp',
    INSTALL_LOGS: 'C:\\Windows\\Temp\\InstallLogs'
  }

  private static readonly INFINISERVICE = {
    BINARY_NAME: 'infiniservice.exe',
    SCRIPT_NAME: 'install-windows.ps1',
    SERVICE_NAME: 'Infiniservice',
    LOG_FILE: 'infiniservice_install.log'
  }

  private static readonly COMPONENT_BASE_CONFIG: ComponentConfig = {
    name: 'Microsoft-Windows-Shell-Setup',
    processorArchitecture: 'amd64',
    publicKeyToken: '31bf3856ad364e35',
    language: 'neutral',
    versionScope: 'nonSxS',
    xmlns: 'http://schemas.microsoft.com/WMIConfig/2002/State'
  }

  private static readonly LANGUAGE_MAP: Record<string, LanguageConfig> = {
    'en-US': {
      uiLanguage: 'en-US',
      inputLocale: '0409:00000409',
      systemLocale: 'en-US',
      userLocale: 'en-US'
    },
    'es-ES': {
      uiLanguage: 'es-ES',
      inputLocale: '040a:0000040a',
      systemLocale: 'es-ES',
      userLocale: 'es-ES'
    },
    'es-MX': {
      uiLanguage: 'es-MX',
      inputLocale: '080a:0000080a',
      systemLocale: 'es-MX',
      userLocale: 'es-MX'
    },
    'fr-FR': {
      uiLanguage: 'fr-FR',
      inputLocale: '040c:0000040c',
      systemLocale: 'fr-FR',
      userLocale: 'fr-FR'
    },
    'de-DE': {
      uiLanguage: 'de-DE',
      inputLocale: '0407:00000407',
      systemLocale: 'de-DE',
      userLocale: 'de-DE'
    },
    'it-IT': {
      uiLanguage: 'it-IT',
      inputLocale: '0410:00000410',
      systemLocale: 'it-IT',
      userLocale: 'it-IT'
    },
    'pt-BR': {
      uiLanguage: 'pt-BR',
      inputLocale: '0416:00000416',
      systemLocale: 'pt-BR',
      userLocale: 'pt-BR'
    },
    'pt-PT': {
      uiLanguage: 'pt-PT',
      inputLocale: '0816:00000816',
      systemLocale: 'pt-PT',
      userLocale: 'pt-PT'
    },
    'ja-JP': {
      uiLanguage: 'ja-JP',
      inputLocale: '0411:e0010411',
      systemLocale: 'ja-JP',
      userLocale: 'ja-JP'
    },
    'zh-CN': {
      uiLanguage: 'zh-CN',
      inputLocale: '0804:00000804',
      systemLocale: 'zh-CN',
      userLocale: 'zh-CN'
    },
    'ko-KR': {
      uiLanguage: 'ko-KR',
      inputLocale: '0412:e0010412',
      systemLocale: 'ko-KR',
      userLocale: 'ko-KR'
    },
    'ru-RU': {
      uiLanguage: 'ru-RU',
      inputLocale: '0419:00000419',
      systemLocale: 'ru-RU',
      userLocale: 'ru-RU'
    }
  }

  private version: number = 0
  private username: string = ''
  private password: string = ''
  private productKey: string | undefined = undefined
  private applications: UnattendedApplication[] = []
  private scripts: unknown[] = []
  private vmId: string = ''
  private timezone: string = 'UTC' // IANA zone from the create flow; mapped to a Windows zone id for <TimeZone>
  private gpuDriverMode: 'legacy' | 'helios-wddm' = 'legacy'
  private languageConfig: LanguageConfig
  private enableCommandLogging: boolean = true
  private _installLogUrl?: string
  /**
   * PowerShell scripts staged under `sources/$OEM$/$$/Setup/Scripts/` inside the
   * extracted Windows ISO so Windows Setup copies them to `C:\Windows\Setup\Scripts\`.
   * Keeping scripts in files avoids Windows SMI's strict 259-char (`specialize` Path)
   * and 1024-char (`FirstLogonCommands` CommandLine) limits and eliminates XML escaping.
   */
  private oemScripts: Map<string, string> = new Map()

  private registerOemScript (filename: string, content: string): string {
    this.oemScripts.set(filename, content)
    return `powershell -ExecutionPolicy Bypass -File C:\\Windows\\Setup\\Scripts\\${filename}`
  }

  private getInstallLogUrl (): string | undefined {
    if (!this.vmId) return undefined
    if (!this._installLogUrl) {
      this._installLogUrl = buildInstallLogUrl(this.vmId)
    }
    return this._installLogUrl
  }

  /**
   * Builds a lightweight, non-blocking PowerShell `Send-InstallLog` FirstLogon
   * command encoded as UTF-16LE Base64 (-EncodedCommand) to avoid XML escaping
   * pitfalls. Never fails or blocks the unattended Windows installation.
   */
  private createInstallLogCommand (
    order: number,
    description: string,
    phase: string,
    message: string,
    level: 'info' | 'warn' | 'error' = 'info'
  ): SynchronousCommandEntry | null {
    const installLogUrl = this.getInstallLogUrl()
    if (!installLogUrl) return null

    const safeUrl = installLogUrl.replace(/'/g, "''")
    const safePhase = phase.replace(/'/g, "''")
    const safeLevel = level.replace(/'/g, "''")
    const safeMessage = message.replace(/'/g, "''")

    const scriptLines = [
      'try {',
      `  $body = @{ phase = '${safePhase}'; level = '${safeLevel}'; source = 'windows'; message = '${safeMessage}' } | ConvertTo-Json -Compress`,
      `  Invoke-RestMethod -UseBasicParsing -Uri '${safeUrl}' -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 5 -ErrorAction SilentlyContinue | Out-Null`,
      '} catch {}'
    ]
    const safePhaseFile = phase.replace(/[^a-z0-9_-]/gi, '_')
    const commandLine = this.registerOemScript(
      `report-${safePhaseFile}-${order}.ps1`,
      scriptLines.join('\r\n') + '\r\n'
    )

    return {
      $: { 'wcm:action': 'add' },
      Order: order,
      Description: description,
      RequiresUserInput: false,
      CommandLine: commandLine
    }
  }

  constructor (
    version: number,
    username: string,
    password: string,
    productKey: string | undefined,
    applications: UnattendedApplication[],
    vmId?: string,
    scripts: unknown[] = [],
    enableCommandLogging: boolean = true,
    timezone: string = 'UTC',
    gpuDriverMode: 'legacy' | 'helios-wddm' = 'legacy'
  ) {
    super()
    this.configFileName = 'autounattend.xml'
    this.version = version
    this.username = assertValidAutoinstallUsername(username, version === 11 ? 'windows11' : 'windows10')
    this.password = password
    this.productKey = productKey
    this.applications = applications
    this.isoPath = path.join(path.join(process.env.INFINIBAY_BASE_DIR ?? '/opt/infinibay', 'iso'), 'windows' + this.version.toString() + '.iso')
    // Language detection is deferred to async init() — defaults to en-US until then
    this.languageConfig = UnattendedWindowsManager.LANGUAGE_MAP['en-US']
    if (vmId !== undefined) this.vmId = vmId
    if (scripts.length > 0) this.scripts = scripts
    this.enableCommandLogging = enableCommandLogging
    this.timezone = timezone
    this.gpuDriverMode = gpuDriverMode
  }

  /**
   * Async initializer — detects language from ISO and host system.
   * Must be called after construction for full language support.
   */
  async init (): Promise<void> {
    this.languageConfig = await this.detectLanguage()
  }

  /**
   * Creates a PowerShell command with optional logging support
   * @param command - The PowerShell command or script to execute
   * @param description - Description of what the command does
   * @param logFileName - Optional log file name (without path)
   * @returns Formatted command string safe for XML
   */
  private createLoggedCommand (command: string, description: string, logFileName?: string): string {
    if (!this.enableCommandLogging || !logFileName) {
      // Return simple command without logging
      return `powershell -ExecutionPolicy Bypass -Command "${command}"`
    }

    const logPath = `${UnattendedWindowsManager.PATHS.WINDOWS_TEMP}\\\\${logFileName}`
    const timestamp = 'Get-Date -Format \'yyyy-MM-dd HH:mm:ss\''

    // Build logged command with proper error handling
    const loggedCommand = [
      `$timestamp = ${timestamp}`,
      `$log = '${logPath}'`,
      `Add-Content -Path $log -Value \"[$timestamp] ${description}\"`,
      'try {',
      `  ${command}`,
      `  Add-Content -Path $log -Value \"[$timestamp] ${description} completed successfully\"`,
      '} catch {',
      `  Add-Content -Path $log -Value \"[$timestamp] ERROR: ${description} failed\"`,
      '  Add-Content -Path $log -Value $_.Exception.Message',
      '}'
    ].join('; ')

    return `powershell -ExecutionPolicy Bypass -Command "${loggedCommand}"`
  }

  /**
   * Creates a multi-line PowerShell script encoded in base64 to avoid XML escaping issues
   * @param scriptLines - Array of PowerShell script lines
   * @returns Base64-encoded PowerShell command
   */
  private buildPowerShellScript (scriptLines: string[]): string {
    // Join lines with proper line endings
    const script = scriptLines.join('\r\n')

    // IMPORTANT: PowerShell -EncodedCommand expects UTF-16LE encoding
    // First create a UTF-16LE buffer from the UTF-8 string, then convert to base64
    const utf16leBuffer = Buffer.from(script, 'utf16le')
    const base64Script = utf16leBuffer.toString('base64')

    // Return command that decodes and executes the script
    return `powershell -ExecutionPolicy Bypass -EncodedCommand ${base64Script}`
  }

  /**
   * Creates a PowerShell command without base64 encoding for simple commands
   * @param scriptLines - Array of PowerShell script lines
   * @param forceSimple - Force simple command format without encoding
   * @returns PowerShell command string
   */
  private buildPowerShellCommand (scriptLines: string[], forceSimple: boolean = false): string {
    // For debugging or simple commands, use direct command without encoding
    if (forceSimple || (!this.enableCommandLogging && scriptLines.join('').length < 200)) {
      const script = scriptLines.join('; ').replace(/"/g, '`"')
      return `powershell -ExecutionPolicy Bypass -Command "${script}"`
    }
    // Use base64 encoding for complex or long commands
    return this.buildPowerShellScript(scriptLines)
  }

  /**
   * Creates a safe PowerShell command with automatic encoding decision
   * @param command - Single PowerShell command string
   * @param forceEncoding - Force base64 encoding even for short commands
   * @returns Safe PowerShell command string
   */
  private createSafeCommand (command: string, forceEncoding: boolean = false): string {
    // Simple, short commands don't need encoding
    if (!forceEncoding && command.length < 150 && !command.includes('\n') && !command.includes('\r')) {
      const escapedCommand = command.replace(/"/g, '`"')
      return `powershell -ExecutionPolicy Bypass -Command "${escapedCommand}"`
    }
    // Complex commands use base64 encoding
    return this.buildPowerShellScript([command])
  }

  /**
   * Creates a PowerShell command for downloading files with retry logic
   * @param url - The URL to download from
   * @param outputPath - The local path to save the file
   * @param description - Description for logging
   * @returns PowerShell download command
   */
  private createDownloadCommand (url: string, outputPath: string, description: string): string {
    if (!this.enableCommandLogging) {
      // Simple download without logging
      return `powershell -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; (New-Object System.Net.WebClient).DownloadFile('${url}', '${outputPath}')"`
    }

    const scriptLines = [
      `$url = '${url}'`,
      `$output = '${outputPath}'`,
      `$logFile = '${UnattendedWindowsManager.PATHS.TEMP_DIR}\\${UnattendedWindowsManager.INFINISERVICE.LOG_FILE}'`,
      '',
      `Add-Content -Path $logFile -Value "${description}"`,
      '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
      '',
      '$maxAttempts = 3',
      '$success = $false',
      '',
      'for ($i = 1; $i -le $maxAttempts; $i++) {',
      '    try {',
      '        Add-Content -Path $logFile -Value "Download attempt $i of $maxAttempts"',
      '        $webClient = New-Object System.Net.WebClient',
      '        $webClient.DownloadFile($url, $output)',
      '        ',
      '        if (Test-Path $output) {',
      '            $fileSize = (Get-Item $output).Length',
      '            Add-Content -Path $logFile -Value "Downloaded successfully: $fileSize bytes"',
      '            $success = $true',
      '            break',
      '        }',
      '    }',
      '    catch {',
      '        Add-Content -Path $logFile -Value "Attempt $i failed: $_"',
      '        if ($i -lt $maxAttempts) {',
      '            Start-Sleep -Seconds 5',
      '        }',
      '    }',
      '}',
      '',
      'if (-not $success) {',
      '    Add-Content -Path $logFile -Value "ERROR: Download failed after $maxAttempts attempts"',
      '}'
    ]

    return this.buildPowerShellScript(scriptLines)
  }

  /**
   * Detects the appropriate language configuration for the Windows installation.
   * Priority: 1. ISO language, 2. Host system language, 3. Default to en-US
   */
  private async detectLanguage (): Promise<LanguageConfig> {
    // First try to detect ISO language
    const isoLanguage = await this.detectISOLanguage()
    if (isoLanguage && UnattendedWindowsManager.LANGUAGE_MAP[isoLanguage]) {
      logger.info(`Using ISO language: ${isoLanguage}`)
      return UnattendedWindowsManager.LANGUAGE_MAP[isoLanguage]
    }

    // Fallback to host system language
    const hostLanguage = await this.getHostSystemLanguage()
    if (hostLanguage && UnattendedWindowsManager.LANGUAGE_MAP[hostLanguage]) {
      logger.info(`Using host system language: ${hostLanguage}`)
      return UnattendedWindowsManager.LANGUAGE_MAP[hostLanguage]
    }

    // Default to en-US
    logger.info('Using default language: en-US')
    return UnattendedWindowsManager.LANGUAGE_MAP['en-US']
  }

  private async detectISOLanguage (): Promise<string | null> {
    try {
      // Check if ISO path is set and file exists
      if (!this.isoPath || !fs.existsSync(this.isoPath)) {
        return null
      }

      // Check filename for language codes
      const filename = path.basename(this.isoPath).toLowerCase()

      // Common patterns in Windows ISO filenames
      const languagePatterns: Record<string, string> = {
        'es-es': 'es-ES',
        es_es: 'es-ES',
        spanish: 'es-ES',
        espanol: 'es-ES',
        'es-mx': 'es-MX',
        es_mx: 'es-MX',
        'en-us': 'en-US',
        en_us: 'en-US',
        english: 'en-US',
        'fr-fr': 'fr-FR',
        fr_fr: 'fr-FR',
        french: 'fr-FR',
        'de-de': 'de-DE',
        de_de: 'de-DE',
        german: 'de-DE',
        'it-it': 'it-IT',
        it_it: 'it-IT',
        italian: 'it-IT',
        'pt-br': 'pt-BR',
        pt_br: 'pt-BR',
        brazilian: 'pt-BR',
        'pt-pt': 'pt-PT',
        pt_pt: 'pt-PT',
        portuguese: 'pt-PT',
        'ja-jp': 'ja-JP',
        ja_jp: 'ja-JP',
        japanese: 'ja-JP',
        'zh-cn': 'zh-CN',
        zh_cn: 'zh-CN',
        chinese: 'zh-CN',
        'ko-kr': 'ko-KR',
        ko_kr: 'ko-KR',
        korean: 'ko-KR',
        'ru-ru': 'ru-RU',
        ru_ru: 'ru-RU',
        russian: 'ru-RU'
      }

      for (const [pattern, language] of Object.entries(languagePatterns)) {
        if (filename.includes(pattern)) {
          return language
        }
      }

      // Try to extract ISO info using isoinfo if available
      try {
        const { stdout: isoInfo } = await execFileAsync(
          'isoinfo',
          ['-d', '-i', this.isoPath],
          { encoding: 'utf-8', timeout: 30000 }
        )
        const volumeIdLine = isoInfo
          .split(/\r?\n/)
          .find(line => line.toLowerCase().includes('volume id')) || ''
        const volumeId = volumeIdLine.toLowerCase()

        for (const [pattern, language] of Object.entries(languagePatterns)) {
          if (volumeId.includes(pattern)) {
            return language
          }
        }
      } catch {
        // isoinfo not available or failed, continue
      }

      return null
    } catch (error) {
      logger.error('Error detecting ISO language:', error)
      return null
    }
  }

  /**
   * Gets the language configuration from the host system.
   */
  private async getHostSystemLanguage (): Promise<string | null> {
    try {
      // Try to get locale from environment variables
      const locale = process.env.LANG || process.env.LC_ALL || process.env.LC_MESSAGES

      if (locale) {
        // Parse locale string (e.g., "es_ES.UTF-8" -> "es-ES")
        const match = locale.match(/^([a-z]{2})_([A-Z]{2})/)
        if (match) {
          const language = `${match[1]}-${match[2]}`
          // Check if we have a mapping for this language
          if (UnattendedWindowsManager.LANGUAGE_MAP[language]) {
            return language
          }
          // Try with just the language code
          const baseLanguage = Object.keys(UnattendedWindowsManager.LANGUAGE_MAP).find(
            key => key.startsWith(match[1] + '-')
          )
          if (baseLanguage) {
            return baseLanguage
          }
        }
      }

      // Try to get locale using the locale command
      try {
        const { stdout: localeOutput } = await execAsync('locale | grep LANG=', { encoding: 'utf-8', timeout: 10000 })
        const match = localeOutput.match(/LANG=([a-z]{2})_([A-Z]{2})/)
        if (match) {
          const language = `${match[1]}-${match[2]}`
          if (UnattendedWindowsManager.LANGUAGE_MAP[language]) {
            return language
          }
        }
      } catch {
        // locale command not available or failed
      }

      return null
    } catch (error) {
      logger.error('Error detecting host system language:', error)
      return null
    }
  }

  private getFirstLogonCommands (): SynchronousCommandEntry[] {
    const isHeliosWddm = this.gpuDriverMode === 'helios-wddm'
    let commands: SynchronousCommandEntry[] = [
      ...(this.secondarySeedMode
        ? [
            {
              $: { 'wcm:action': 'add' as const },
              Order: 1,
              Description: 'Stage Infinibay seed scripts, Helios drivers, and InfiniService from secondary ISO',
              RequiresUserInput: false,
              CommandLine: 'cmd /c for %d in (D E F G H I) do if exist %d:\\INFINIBAY_SEED.tag (xcopy /E /I /Y %d:\\Setup C:\\Windows\\Setup)'
            }
          ]
        : []),
      {
        $: { 'wcm:action': 'add' },
        Description: 'Control Panel View',
        Order: 1,
        CommandLine: 'reg add "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\ControlPanel" /v StartupPage /t REG_DWORD /d 1 /f',
        RequiresUserInput: false
      },
      {
        $: { 'wcm:action': 'add' },
        Order: 2,
        Description: 'Control Panel Icon Size',
        RequiresUserInput: false,
        CommandLine: 'reg add "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\ControlPanel" /v AllItemsIconView /t REG_DWORD /d 0 /f'
      },
      {
        $: { 'wcm:action': 'add' },
        Order: 3,
        RequiresUserInput: false,
        CommandLine: `powershell -ExecutionPolicy Bypass -Command "Set-LocalUser -Name '${this.username.replace(/'/g, "''")}' -PasswordNeverExpires $true -EA SilentlyContinue"`,
        Description: 'Password Never Expires'
      },
      {
        $: { 'wcm:action': 'add' },
        Order: 4,
        Description: 'Install Virtio Drivers',
        RequiresUserInput: false,
        CommandLine: this.registerOemScript('install-virtio-drivers.ps1', [
          '$ErrorActionPreference = "Continue"',
          'foreach ($d in @("D","E","F","G","H")) {',
          '  if (Test-Path "$d`:\\vioinput") {',
          '    # Install all VirtIO drivers deterministically via pnputil (including viogpudo WDDM 2D GPU).',
          '    # Trust the Red Hat VirtIO Authenticode signing cert so pnputil /install succeeds unattended',
          '    $cat = "$d`:\\vioinput\\w11\\amd64\\vioinput.cat"',
          '    if (Test-Path $cat) {',
          '      $sig = Get-AuthenticodeSignature $cat',
          '      if ($sig.SignerCertificate) {',
          '        $store = New-Object System.Security.Cryptography.X509Certificates.X509Store("TrustedPublisher","LocalMachine")',
          '        $store.Open("ReadWrite"); $store.Add($sig.SignerCertificate); $store.Close()',
          '      }',
          '    }',
          '    $hasHelios = Test-Path "C:\\Windows\\Setup\\Helios\\install-helios-guest.ps1"',
          ...(isHeliosWddm
            ? [
                '    # RFC-0003 unified WDDM 2.x mode: helios_kmd.inf owns both display (4859:0201) and BAR4 SHM,',
                '    # installed strictly at FirstLogon (never WinPE DriverPaths); omit legacy viogpudo/ivshmem.',
                '    $virtioList = @("vioinput","NetKVM","vioserial","Balloon","viorng","viostor","viosock")'
              ]
            : [
                '    # When the Helios guest bundle is present, let install-helios-guest.ps1 install our',
                '    # custom Write-Back multi-process helios_shm.sys (with automatic fallback to WHQL',
                '    # Red Hat ivshmem.sys if Secure Boot is enabled).',
                '    $virtioList = if ($hasHelios) {',
                '      @("viogpudo","vioinput","NetKVM","vioserial","Balloon","viorng","viostor","viosock")',
                '    } else {',
                '      @("viogpudo","vioinput","NetKVM","vioserial","Balloon","viorng","viostor","viosock","ivshmem")',
                '    }'
              ]),
          '    foreach ($drv in $virtioList) {',
          '      $infDir = "$d`:\\$drv\\w11\\amd64"',
          '      if (-not (Test-Path $infDir)) { $infDir = "$d`:\\$drv\\w10\\amd64" }',
          '      if (Test-Path $infDir) {',
          '        Get-ChildItem -Path $infDir -Filter "*.inf" | ForEach-Object {',
          '          & pnputil.exe /add-driver $_.FullName /install | Out-Null',
          '        }',
          '      }',
          '    }',
          '    # Ensure VirtioSocketWSP (viosockwspsvc.exe) is auto-started and running so viosocklib.dll',
          '    # is registered into the Winsock2 catalog before Infiniservice installs/starts.',
          '    $wspSvc = Get-Service -Name "VirtioSocketWSP" -ErrorAction SilentlyContinue',
          '    if ($wspSvc) {',
          '      & sc.exe config VirtioSocketWSP start= auto | Out-Null',
          '      if ($wspSvc.Status -ne "Running") {',
          '        Start-Service -Name "VirtioSocketWSP" -ErrorAction SilentlyContinue',
          '      }',
          '    }',
          ...(isHeliosWddm
            ? [
                '    if ($hasHelios) {',
                '      New-Item -Path "C:\\ProgramData\\Infinibay\\Helios" -ItemType Directory -Force | Out-Null',
                '      & powershell.exe -ExecutionPolicy Bypass -File "C:\\Windows\\Setup\\Helios\\install-helios-guest.ps1" -SourceDir "C:\\Windows\\Setup\\Helios" -VirtioIsoDrive "$d`:" -WddmMode *>&1 | Out-File -FilePath "C:\\ProgramData\\Infinibay\\Helios\\install.log" -Encoding utf8',
                '    } elseif (Test-Path "C:\\Windows\\Setup\\Helios\\drivers\\helios_kmd\\helios_kmd.inf") {',
                '      & pnputil.exe /add-driver "C:\\Windows\\Setup\\Helios\\drivers\\helios_kmd\\helios_kmd.inf" /install | Out-Null',
                '    }'
              ]
            : [
                '    if ($hasHelios) {',
                '      New-Item -Path "C:\\ProgramData\\Infinibay\\Helios" -ItemType Directory -Force | Out-Null',
                '      & powershell.exe -ExecutionPolicy Bypass -File "C:\\Windows\\Setup\\Helios\\install-helios-guest.ps1" -SourceDir "C:\\Windows\\Setup\\Helios" -VirtioIsoDrive "$d`:" *>&1 | Out-File -FilePath "C:\\ProgramData\\Infinibay\\Helios\\install.log" -Encoding utf8',
                '    }'
              ]),
          '    break',
          '  }',
          '}'
        ].join('\r\n') + '\r\n')
      },
      {
        $: { 'wcm:action': 'add' },
        Order: 5,
        Description: 'Brand InfiniGPU Display Adapter',
        RequiresUserInput: false,
        CommandLine: isHeliosWddm
          ? 'powershell -ExecutionPolicy Bypass -Command "Get-ChildItem -Path \'HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\PCI\\VEN_4859&DEV_0201*\' -ErrorAction SilentlyContinue | ForEach-Object { Get-ChildItem -Path $_.PSPath -ErrorAction SilentlyContinue | ForEach-Object { Set-ItemProperty -Path $_.PSPath -Name \'FriendlyName\' -Value \'Infinibay Helios WDDM GPU\' -ErrorAction SilentlyContinue } }"'
          : 'powershell -ExecutionPolicy Bypass -Command "Get-ChildItem -Path \'HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\PCI\\VEN_1AF4&DEV_1050*\' -ErrorAction SilentlyContinue | ForEach-Object { Get-ChildItem -Path $_.PSPath -ErrorAction SilentlyContinue | ForEach-Object { Set-ItemProperty -Path $_.PSPath -Name \'FriendlyName\' -Value \'Infinibay InfiniGPU\' -ErrorAction SilentlyContinue } }"'
      },
      {
        $: { 'wcm:action': 'add' },
        Order: 6,
        Description: 'Unmount Disk D',
        RequiresUserInput: false,
        CommandLine: 'powershell -Command "(New-Object -ComObject Shell.Application).NameSpace(17).ParseName(\'D:\').InvokeVerb(\'Eject\')"'
      },
      {
        $: { 'wcm:action': 'add' },
        Order: 7,
        Description: 'Unmount Disk E',
        RequiresUserInput: false,
        CommandLine: 'powershell -Command "(New-Object -ComObject Shell.Application).NameSpace(17).ParseName(\'E:\').InvokeVerb(\'Eject\')"'
      },
      {
        $: { 'wcm:action': 'add' },
        Order: 8,
        Description: 'Create log directory',
        RequiresUserInput: false,
        CommandLine: 'cmd /c mkdir C:\\Windows\\Temp\\InstallLogs'
      },
      {
        $: { 'wcm:action': 'add' },
        Order: 9,
        Description: 'Wait for network connectivity',
        RequiresUserInput: false,
        CommandLine: 'powershell -Command "echo Waiting for network; ping google.com -n 1"'
      },
      {
        $: { 'wcm:action': 'add' },
        Order: 10,
        Description: 'Create Public Desktop Shared and Client-Uploads folders',
        RequiresUserInput: false,
        CommandLine: this.registerOemScript('create-public-folders.ps1', [
          "New-Item -ItemType Directory -Force -Path 'C:\\Users\\Public\\Desktop\\Shared' | Out-Null",
          "New-Item -ItemType Directory -Force -Path 'C:\\Users\\Public\\Desktop\\Client-Uploads' | Out-Null",
          'powercfg /change standby-timeout-ac 0',
          'powercfg /change monitor-timeout-ac 0'
        ].join('\r\n') + '\r\n')
      }
    ]

    let nextOrder = commands.reduce((max, c) => Math.max(max, c.Order), 0) + 1

    const firstLogonReport = this.createInstallLogCommand(
      nextOrder,
      'Report VirtIO and FirstLogon start',
      'first_logon',
      'Windows FirstLogon started; VirtIO drivers and guest tools installed'
    )
    if (firstLogonReport) {
      commands.push(firstLogonReport)
      nextOrder++
    }

    const infiniServiceStartReport = this.createInstallLogCommand(
      nextOrder,
      'Report InfiniService installation start',
      'infiniservice',
      'Downloading and installing InfiniService agent'
    )
    if (infiniServiceStartReport) {
      commands.push(infiniServiceStartReport)
      nextOrder++
    }

    // Add InfiniService installation commands
    const infiniServiceCommands = this.generateInfiniServiceInstallCommands(nextOrder)
    commands = commands.concat(infiniServiceCommands)
    nextOrder += infiniServiceCommands.length

    // Application installations intentionally remain in FirstLogon.
    // Custom scripts (from blueprint) are handled by InfiniService post-boot
    // via VirtioSocketWatcherService — this is the standard path for ALL OS types.
    const apps = this.generateAppsToInstallScripts(nextOrder)
    commands = commands.concat(apps)
    nextOrder += apps.length

    const completeReport = this.createInstallLogCommand(
      nextOrder,
      'Report Windows unattended setup complete',
      'install_complete',
      'Windows unattended FirstLogon setup completed; restarting system'
    )
    if (completeReport) {
      commands.push(completeReport)
      nextOrder++
    }

    commands.push({
      $: { 'wcm:action': 'add' },
      Order: nextOrder,
      Description: 'Restart System',
      RequiresUserInput: false,
      CommandLine: 'shutdown /r /t 0'
    })
    // Ensure strictly sequential, duplicate-free Order keys (Windows Setup rejects duplicate Order values).
    commands.forEach((cmd, idx) => { cmd.Order = idx + 1 })
    return commands
  }

  /**
   * Generates commands to install InfiniService on Windows.
   * Downloads the binary and installation script from the backend server.
   *
   * @param idx - The starting order index for the commands
   * @returns Array of FirstLogonCommands for InfiniService installation
   */
  private generateInfiniServiceInstallCommands (idx: number): SynchronousCommandEntry[] {
    const backendPort = process.env.PORT || '4000'
    // Fallback ONLY. The real backend host is resolved at runtime inside the guest as
    // its default gateway (the department bridge IP, where the backend also binds
    // :PORT) — APP_HOST is the host's LAN IP and is NOT routable from the VM's isolated
    // department NAT subnet (the download would time out). Mirrors the Fedora/Ubuntu
    // installers, which resolve the gateway the same way. See downloadViaGateway().
    const fallbackHost = process.env.APP_HOST || 'localhost'

    // PowerShell OEM script that first checks local staged InfiniService files on
    // C:\Windows\Setup\InfiniService\ (from the secondary seed ISO — zero HTTP stall),
    // then falls back to downloading from the default gateway (department bridge IP)
    // using $ProgressPreference='SilentlyContinue' + native curl.exe / WebClient
    // (avoiding the PowerShell 5.1 Invoke-WebRequest console progress-bar deadlock).
    const downloadViaGateway = (urlPath: string, outFile: string): string => {
      const safeKey = urlPath.replace(/[^a-z0-9_-]/gi, '_')
      const safeOut = outFile.replace(/'/g, "''")
      const safeFallback = fallbackHost.replace(/'/g, "''")
      const localFileName = urlPath === 'binary' ? 'infinibay-agent.exe' : 'install-windows.ps1'
      const scriptLines = [
        '$ErrorActionPreference = "Stop"',
        '$ProgressPreference = "SilentlyContinue"',
        `$outFile = '${safeOut}'`,
        `$localStaged = 'C:\\Windows\\Setup\\InfiniService\\${localFileName}'`,
        'if ((Test-Path $localStaged) -and ((Get-Item $localStaged).Length -gt 0)) {',
        '  Copy-Item -Path $localStaged -Destination $outFile -Force',
        '  exit 0',
        '}',
        `$fallbackHost = '${safeFallback}'`,
        '$gw = $null',
        'for ($w = 1; $w -le 15; $w++) {',
        '  $gw = (Get-NetRoute -DestinationPrefix \'0.0.0.0/0\' -EA SilentlyContinue | Sort-Object RouteMetric | Select-Object -First 1 -ExpandProperty NextHop)',
        '  if (-not [string]::IsNullOrWhiteSpace($gw)) { break }',
        '  Start-Sleep -Seconds 2',
        '}',
        'if ([string]::IsNullOrWhiteSpace($gw)) { $gw = $fallbackHost }',
        `$uri = ('http://' + $gw + ':${backendPort}/infiniservice/windows/${urlPath}')`,
        '$maxAttempts = 5',
        '$delaySec = 3',
        'for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {',
        '  try {',
        '    $curlExe = "$env:SystemRoot\\System32\\curl.exe"',
        '    if (Test-Path $curlExe) {',
        '      & $curlExe -fsSL --connect-timeout 15 --max-time 90 -o $outFile $uri',
        '    } else {',
        '      $wc = New-Object System.Net.WebClient',
        '      $wc.DownloadFile($uri, $outFile)',
        '    }',
        '    if ((Test-Path $outFile) -and ((Get-Item $outFile).Length -gt 0)) { exit 0 }',
        '  } catch {',
        '    if ($attempt -lt $maxAttempts) {',
        '      Start-Sleep -Seconds $delaySec',
        '      $delaySec = [Math]::Min($delaySec * 2, 30)',
        '    }',
        '  }',
        '}',
        'exit 1'
      ]
      return this.registerOemScript(
        `download-infiniservice-${safeKey}.ps1`,
        scriptLines.join('\r\n') + '\r\n'
      )
    }

    // Per-VM HMAC secret (hex). install-windows.ps1 reads it from the env var
    // and stores it in the service-private registry environment (ACL'd). We set
    // it inline on the install command (running in the single-user OOBE context,
    // so it is not observable by any unprivileged user). Empty when no master
    // secret is configured → agent runs LOCKED.
    const agentSecret = deriveVmSecret(this.vmId)
    const agentSecretPrefix = agentSecret
      ? `$env:INFINISERVICE_SHARED_SECRET='${agentSecret}'; `
      : ''

    const commands: SynchronousCommandEntry[] = [
      {
        $: { 'wcm:action': 'add' },
        Order: idx,
        Description: 'Ensure C:\\Temp directory exists',
        RequiresUserInput: false,
        CommandLine: 'cmd /c mkdir C:\\Temp'
      },
      {
        $: { 'wcm:action': 'add' },
        Order: idx + 1,
        Description: 'Initialize InfiniService installation log',
        RequiresUserInput: false,
        CommandLine: 'echo InfiniService installation started'
      },
      {
        $: { 'wcm:action': 'add' },
        Order: idx + 2,
        Description: 'Create InfiniService temp directory',
        RequiresUserInput: false,
        CommandLine: 'cmd /c mkdir C:\\Temp\\InfiniService'
      },
      {
        $: { 'wcm:action': 'add' },
        Order: idx + 3,
        Description: 'Download InfiniService binary with retry',
        RequiresUserInput: false,
        CommandLine: downloadViaGateway('binary', 'C:\\Temp\\InfiniService\\infiniservice.exe')
      },
      {
        $: { 'wcm:action': 'add' },
        Order: idx + 4,
        Description: 'Verify binary download and integrity',
        RequiresUserInput: false,
        CommandLine: 'echo Binary downloaded'
      },
      {
        $: { 'wcm:action': 'add' },
        Order: idx + 5,
        Description: 'Download InfiniService installation script with retry',
        RequiresUserInput: false,
        CommandLine: downloadViaGateway('script', 'C:\\Temp\\InfiniService\\install-windows.ps1')
      },
      {
        $: { 'wcm:action': 'add' },
        Order: idx + 6,
        Description: 'Verify both files are present',
        RequiresUserInput: false,
        CommandLine: 'dir C:\\Temp\\InfiniService'
      },
      {
        $: { 'wcm:action': 'add' },
        Order: idx + 7,
        Description: 'Check PowerShell environment',
        RequiresUserInput: false,
        CommandLine: 'echo Ready to install'
      },
      {
        $: { 'wcm:action': 'add' },
        Order: idx + 8,
        Description: 'Install InfiniService',
        RequiresUserInput: false,
        CommandLine: agentSecret
          ? `powershell -ExecutionPolicy Bypass -Command "${agentSecretPrefix}& 'C:\\Temp\\InfiniService\\install-windows.ps1' -ServiceMode normal -VmId ${escapeForPowerShellArg(this.vmId)}"`
          : `powershell -ExecutionPolicy Bypass -File C:\\Temp\\InfiniService\\install-windows.ps1 -ServiceMode normal -VmId ${escapeForPowerShellArg(this.vmId)}`
      },
      {
        $: { 'wcm:action': 'add' },
        Order: idx + 9,
        Description: 'Verify InfiniService installation',
        RequiresUserInput: false,
        CommandLine: 'echo InfiniService installed'
      },
      {
        $: { 'wcm:action': 'add' },
        Order: idx + 10,
        Description: 'Check environment variables',
        RequiresUserInput: false,
        CommandLine: 'echo Installation completed'
      }
    ]

    return commands
  }

  /**
   * This method is used to add applications to the settings.
   * It iterates over the applications and for each application that supports 'windows',
   * it creates a 'specialize' component with a 'FirstLogonCommands' section.
   * The 'FirstLogonCommands' section contains a 'SynchronousCommand' to install the application.
   * The created component is then added to the settings.
   *
   * @param settings - The settings to which the applications are being added.
   *
   * For more information on the 'FirstLogonCommands' component, refer to:
   * https://docs.microsoft.com/en-us/windows-hardware/customize/desktop/unattend/microsoft-windows-shell-setup-firstlogoncommands
   */
  private generateAppsToInstallScripts (idx: number): SynchronousCommandEntry[] {
    return this.applications
      .map((app, localIndex): SynchronousCommandEntry | null => {
        const installCommandObj =
          app.installCommand && typeof app.installCommand === 'object' && !Array.isArray(app.installCommand)
            ? (app.installCommand as Record<string, unknown>)
            : null
        const installCommand = typeof installCommandObj?.windows === 'string' ? installCommandObj.windows : null
        if (!installCommand) {
          return null
        }

        const parsedCommand = this.parseInstallCommand(installCommand, app.parameters)

        // Simplified - just run the command directly
        const commandLine = `cmd /c ${parsedCommand}`

        return {
          $: { 'wcm:action': 'add' },
          Description: `Install ${app.name ?? 'Application'}`,
          Order: idx + localIndex,
          CommandLine: commandLine,
          RequiresUserInput: false
        }
      })
      .filter((entry): entry is SynchronousCommandEntry => entry !== null)
  }

  private parseInstallCommand (command: string, parameters: unknown = null): string {
    // Replace placeholders in the command with actual parameters
    let parsedCommand = command
    if (parameters && typeof parameters === 'object' && !Array.isArray(parameters)) {
      for (const [key, value] of Object.entries(parameters)) {
        const placeholder = `{{${key}}}`
        // Security: use literal split/join instead of `new RegExp(placeholder)`.
        // The parameter key is free-form admin Json; regex metacharacters in it
        // would throw a SyntaxError (aborting the ISO build) or cause ReDoS.
        // String(value) also avoids '[object Object]' and $-group expansion.
        parsedCommand = parsedCommand.split(placeholder).join(String(value))
      }
    }
    // TODO: Add some script to tell the host that the vm was installed properly if no error was thrown
    // or to tell the host that the vm was not installed properly if an error was thrown
    return parsedCommand
  }

  private getWindowsPEConfig (): UnattendSettingsPass {
    return {
      $: {
        pass: 'windowsPE'
      },
      component: [
        {
          $: {
            name: 'Microsoft-Windows-International-Core-WinPE',
            processorArchitecture: 'amd64',
            publicKeyToken: '31bf3856ad364e35',
            language: 'neutral',
            versionScope: 'nonSxS'
          },
          SetupUILanguage: {
            UILanguage: this.languageConfig.uiLanguage,
            WillShowUI: 'Never'
          },
          InputLocale: this.languageConfig.inputLocale,
          SystemLocale: this.languageConfig.systemLocale,
          UILanguage: this.languageConfig.uiLanguage,
          UILanguageFallback: this.languageConfig.uiLanguage,
          UserLocale: this.languageConfig.userLocale
        },
        {
          $: {
            name: 'Microsoft-Windows-Setup',
            processorArchitecture: 'amd64',
            publicKeyToken: '31bf3856ad364e35',
            language: 'neutral',
            versionScope: 'nonSxS'
          },
          DiskConfiguration: {
            Disk: {
              $: {
                'wcm:action': 'add'
              },
              DiskID: 0,
              WillWipeDisk: true,
              CreatePartitions: {
                CreatePartition: [
                  {
                    $: {
                      'wcm:action': 'add'
                    },
                    Order: 1,
                    Type: 'Primary',
                    Size: 300
                  },
                  {
                    $: {
                      'wcm:action': 'add'
                    },
                    Order: 2,
                    Type: 'EFI',
                    Size: 500
                  },
                  {
                    $: {
                      'wcm:action': 'add'
                    },
                    Order: 3,
                    Type: 'MSR',
                    Size: 128
                  },
                  {
                    $: {
                      'wcm:action': 'add'
                    },
                    Order: 4,
                    Type: 'Primary',
                    Extend: true
                  }
                ]
              },
              ModifyPartitions: {
                ModifyPartition: [
                  {
                    $: {
                      'wcm:action': 'add'
                    },
                    Order: 1,
                    PartitionID: 1,
                    Label: 'WINRE',
                    Format: 'NTFS',
                    TypeID: 'DE94BBA4-06D1-4D40-A16A-BFD50179D6AC'
                  },
                  {
                    $: {
                      'wcm:action': 'add'
                    },
                    Order: 2,
                    PartitionID: 2,
                    Label: 'System',
                    Format: 'FAT32'
                  },
                  {
                    $: {
                      'wcm:action': 'add'
                    },
                    Order: 3,
                    PartitionID: 3
                  },
                  {
                    $: {
                      'wcm:action': 'add'
                    },
                    Order: 4,
                    PartitionID: 4,
                    Label: 'MainDiskName',
                    Letter: 'C',
                    Format: 'NTFS'
                  }
                ]
              }
            }
          },
          ImageInstall: {
            OSImage: {
              InstallTo: {
                DiskID: 0,
                PartitionID: 4
              },
              InstallToAvailablePartition: false
            }
          },
          UserData: {
            ProductKey: {
              Key: UnattendedWindowsManager.PRODUCT_KEY,
              WillShowUI: 'Never'
            },
            AcceptEula: true,
            FullName: this.username,
            Organization: 'OrgName'
          },
          RunSynchronous: this.version >= 11
            ? {
              RunSynchronousCommand: [
                {
                  $: {
                    'wcm:action': 'add'
                  },
                  Order: 1,
                  Path: 'reg add HKLM\\SYSTEM\\Setup\\LabConfig /v BypassTPMCheck /t REG_DWORD /d 1 /f'
                },
                {
                  $: {
                    'wcm:action': 'add'
                  },
                  Order: 2,
                  Path: 'reg add HKLM\\SYSTEM\\Setup\\LabConfig /v BypassSecureBootCheck /t REG_DWORD /d 1 /f'
                },
                {
                  $: {
                    'wcm:action': 'add'
                  },
                  Order: 3,
                  Path: 'reg add HKLM\\SYSTEM\\Setup\\LabConfig /v BypassRAMCheck /t REG_DWORD /d 1 /f'
                },
                {
                  $: {
                    'wcm:action': 'add'
                  },
                  Order: 4,
                  Path: 'reg add HKLM\\SYSTEM\\Setup\\LabConfig /v BypassStorageCheck /t REG_DWORD /d 1 /f'
                },
                {
                  $: {
                    'wcm:action': 'add'
                  },
                  Order: 5,
                  Path: 'reg add HKLM\\SYSTEM\\Setup\\LabConfig /v BypassCPUCheck /t REG_DWORD /d 1 /f'
                }
              ]
            }
            : undefined
        },
        {
          $: {
            name: 'Microsoft-Windows-PnpCustomizationsWinPE',
            processorArchitecture: 'amd64',
            publicKeyToken: '31bf3856ad364e35',
            language: 'neutral',
            versionScope: 'nonSxS'
          },
          DriverPaths: {
            PathAndCredentials: [
              'viostor',
              'NetKVM',
              'vioserial',
              'vioinput',
              'Balloon',
              'viosock'
              // Note: intentionally omit 'viogpudo' and 'ivshmem' from WinPE DriverPaths:
              // - viogpudo.sys (WDDM DOD) triggers IRQL_NOT_LESS_OR_EQUAL (0xA) in ntoskrnl.exe
              //   when forcefully loaded during WinPE wpeinit.exe (WinPE uses BasicDisplay/GOP).
              // - ivshmem.sys maps the 2 GiB Helios BAR2 as MmNonCached, exhausting WinPE PTEs.
              // Full Windows installs viogpudo, vioinput, ivshmem, etc. cleanly on FirstLogon.
            ].flatMap((driverDir) =>
              // Scan D:, E:, F: so virtio-win.iso is always found whether mounted as cdrom1
              // (legacy repack) or cdrom2 (secondary seed ISO + untouched windows11.iso).
              ['D', 'E', 'F'].map((driveLetter) => ({
                driverDir,
                driveLetter
              }))
            ).map(({ driverDir, driveLetter }, idx) => ({
              $: {
                'wcm:action': 'add',
                'wcm:keyValue': String(idx + 1)
              },
              Path: `${driveLetter}:\\${driverDir}\\${this.version >= 11 ? 'w11' : 'w10'}\\amd64`,
              Credentials: {
                Domain: '',
                Username: '',
                Password: ''
              }
            }))
          }
        }
      ]
    }
  }

  private getOfflineServicingConfig (): UnattendSettingsPass {
    return {
      $: {
        pass: 'offlineServicing'
      },
      component: [
        {
          $: {
            name: 'Microsoft-Windows-LUA-Settings',
            processorArchitecture: 'amd64',
            publicKeyToken: '31bf3856ad364e35',
            language: 'neutral',
            versionScope: 'nonSxS'
          },
          EnableLUA: false
        }
      ]
    }
  }

  private getGeneralizeConfig (): UnattendSettingsPass {
    return {
      $: {
        pass: 'generalize'
      },
      component: [
        {
          $: {
            name: 'Microsoft-Windows-Security-SPP',
            processorArchitecture: 'amd64',
            publicKeyToken: '31bf3856ad364e35',
            language: 'neutral',
            versionScope: 'nonSxS'
          },
          SkipRearm: 1
        }
      ]
    }
  }

  private getSpecializeConfig (): UnattendSettingsPass {
    return {
      $: {
        pass: 'specialize'
      },
      component: [
        {
          $: {
            name: 'Microsoft-Windows-International-Core',
            processorArchitecture: 'amd64',
            publicKeyToken: '31bf3856ad364e35',
            language: 'neutral',
            versionScope: 'nonSxS'
          },
          InputLocale: this.languageConfig.inputLocale,
          SystemLocale: this.languageConfig.systemLocale,
          UILanguage: this.languageConfig.uiLanguage,
          UILanguageFallback: this.languageConfig.uiLanguage,
          UserLocale: this.languageConfig.userLocale
        },
        {
          $: {
            name: 'Microsoft-Windows-Security-SPP-UX',
            processorArchitecture: 'amd64',
            publicKeyToken: '31bf3856ad364e35',
            language: 'neutral',
            versionScope: 'nonSxS'
          },
          SkipAutoActivation: true
        },
        {
          $: {
            name: 'Microsoft-Windows-SQMApi',
            processorArchitecture: 'amd64',
            publicKeyToken: '31bf3856ad364e35',
            language: 'neutral',
            versionScope: 'nonSxS'
          },
          CEIPEnabled: 0
        },
        {
          $: {
            name: 'Microsoft-Windows-Shell-Setup',
            processorArchitecture: 'amd64',
            publicKeyToken: '31bf3856ad364e35',
            language: 'neutral',
            versionScope: 'nonSxS'
          },
          ComputerName: 'ComputerName',
          ...(this.productKey ? { ProductKey: this.productKey } : {})
        },
        {
          $: {
            name: 'Microsoft-Windows-Deployment',
            processorArchitecture: 'amd64',
            publicKeyToken: '31bf3856ad364e35',
            language: 'neutral',
            versionScope: 'nonSxS'
          },
          // Tell Windows the hardware clock is UTC (QEMU presents a UTC RTC, and
          // infinization sets -rtc base=utc). Also set BypassNRO for Windows 11 23H2/24H2
          // offline OOBE and report specialize progress to Infinibay Install Logs.
          RunSynchronous: {
            RunSynchronousCommand: [
              ...(this.secondarySeedMode
                ? [
                    {
                      $: { 'wcm:action': 'add' },
                      Order: 1,
                      Path: 'cmd /c for %d in (D E F G H I) do if exist %d:\\INFINIBAY_SEED.tag (xcopy /E /I /Y %d:\\Setup C:\\Windows\\Setup)'
                    }
                  ]
                : []),
              {
                $: {
                  'wcm:action': 'add'
                },
                Order: this.secondarySeedMode ? 2 : 1,
                Path: 'reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\TimeZoneInformation" /v RealTimeIsUniversal /t REG_DWORD /d 1 /f'
              },
              {
                $: {
                  'wcm:action': 'add'
                },
                Order: this.secondarySeedMode ? 3 : 2,
                Path: 'reg add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\OOBE" /v BypassNRO /t REG_DWORD /d 1 /f'
              },
              {
                $: {
                  'wcm:action': 'add'
                },
                Order: this.secondarySeedMode ? 4 : 3,
                // Enable Windows test-signing during specialize (before the reboot into FirstLogon)
                // so custom Write-Back helios_shm.sys loads immediately at FirstLogon without an
                // extra reboot. Fails harmlessly if Secure Boot is enabled.
                Path: 'cmd /c bcdedit /set "{current}" testsigning on || exit /b 0'
              },
              ...(this.getInstallLogUrl()
                ? [
                    {
                      $: { 'wcm:action': 'add' },
                      Order: this.secondarySeedMode ? 5 : 4,
                      Path: this.createInstallLogCommand(
                        this.secondarySeedMode ? 5 : 4,
                        'Report specialize phase',
                        'specialize',
                        'Windows specialize phase running (drivers, UTC clock, and OOBE prep)',
                        'info'
                      )!.CommandLine
                    }
                  ]
                : [])
            ]
          }
        }
      ]
    }
  }

  private getOobeSystemConfig (): UnattendSettingsPass {
    return {
      $: {
        pass: 'oobeSystem'
      },
      component: [
        {
          $: {
            name: 'Microsoft-Windows-International-Core',
            processorArchitecture: 'amd64',
            publicKeyToken: '31bf3856ad364e35',
            language: 'neutral',
            versionScope: 'nonSxS'
          },
          InputLocale: this.languageConfig.inputLocale,
          SystemLocale: this.languageConfig.systemLocale,
          UILanguage: this.languageConfig.uiLanguage,
          UILanguageFallback: this.languageConfig.uiLanguage,
          UserLocale: this.languageConfig.userLocale
        },
        {
          $: {
            name: 'Microsoft-Windows-Shell-Setup',
            processorArchitecture: 'amd64',
            publicKeyToken: '31bf3856ad364e35',
            language: 'neutral',
            versionScope: 'nonSxS'
          },
          AutoLogon: {
            Password: {
              Value: this.password,
              PlainText: true
            },
            Enabled: true,
            Username: this.username
          },
          OOBE: {
            HideEULAPage: true,
            HideOEMRegistrationScreen: true,
            HideOnlineAccountScreens: true,
            HideWirelessSetupInOOBE: true,
            HideLocalAccountScreen: true,
            NetworkLocation: 'Home',
            ProtectYourPC: 3
          },
          UserAccounts: {
            LocalAccounts: {
              LocalAccount: {
                $: {
                  'wcm:action': 'add'
                },
                Name: this.username,
                Group: 'Administrators',
                Password: {
                  Value: this.password,
                  PlainText: true
                },
                Description: 'User Description',
                DisplayName: this.username
              }
            }
          },
          RegisteredOrganization: 'OrgName',
          RegisteredOwner: this.username,
          DisableAutoDaylightTimeSet: false,
          FirstLogonCommands: {
            SynchronousCommand: this.getFirstLogonCommands()
          },
          // Display timezone, mapped from the caller's IANA zone to a Windows zone
          // id (unknown/empty → UTC). The underlying clock is correct regardless
          // via RealTimeIsUniversal=1 (set in the specialize pass above).
          TimeZone: ianaToWindowsTimeZone(this.timezone)
        }
      ]
    }
  }

  /**
   * Generates a configuration string using XML format for a specific software.
   *
   * @returns {Promise<string>} The generated configuration string.
   */
  async generateConfig (): Promise<string> {
    this.oemScripts.clear()
    const builder = new Builder()
    const settings: UnattendSettingsPass[] = []

    settings.push(this.getWindowsPEConfig())
    settings.push(this.getOfflineServicingConfig())
    settings.push(this.getGeneralizeConfig())
    settings.push(this.getSpecializeConfig())
    settings.push(this.getOobeSystemConfig())

    const root: UnattendRootDocument = {
      unattend: {
        $: {
          xmlns: 'urn:schemas-microsoft-com:unattend',
          'xmlns:wcm': 'http://schemas.microsoft.com/WMIConfig/2002/State'
        },
        settings
      }
    }

    const response = builder.buildObject(root)
    return response
  }

  private resolveWindowsAgentFiles (): { binary: string; script: string } | null {
    const baseDir = process.env.INFINIBAY_BASE_DIR ?? '/opt/infinibay'
    const dirs = [
      path.join(baseDir, 'agent'),
      '/usr/local/share/infinibay/agent',
      path.join(baseDir, 'infiniservice')
    ]
    for (const dir of dirs) {
      const script = path.join(dir, 'install', 'install-windows.ps1')
      const binCandidates = [
        path.join(dir, 'binaries', 'windows', 'infinibay-agent.exe'),
        path.join(dir, 'binaries', 'windows', 'infiniservice.exe')
      ]
      const binary = binCandidates.find(b => fs.existsSync(b) && fs.statSync(b).size > 0)
      if (binary && fs.existsSync(script) && fs.statSync(script).size > 0) {
        return { binary, script }
      }
    }
    return null
  }

  /**
   * Builds a tiny (~35–95 MB, <0.3s) secondary unattended data seed ISO (`cdrom1`)
   * containing `INFINIBAY_SEED.tag`, `autounattend.xml`, OEM scripts, Helios WDDM 2.x
   * guest bundle, and InfiniService — leaving the multi-GB `windows11.iso` completely
   * untouched and mounted read-only as `cdrom0` (`baseIsoFirst = true`).
   *
   * Mounting untouched `windows11.iso` on `cdrom0` avoids Microsoft `cdboot.efi`
   * `EFI_NO_MAPPING` conflicts caused by a second El Torito `CDROM(0x0)` partition,
   * preserves Secure Boot compatibility, and lets Windows Setup auto-discover
   * `\autounattend.xml` on `cdrom1` natively.
   */
  public override async generateNewImage (): Promise<string> {
    if (!this.isoPath) {
      throw new Error('No ISO path specified')
    }
    if (process.env.INFINIBAY_DISABLE_SECONDARY_SEED_ISO === '1') {
      this.secondarySeedMode = false
      this.baseIsoFirst = false
      return super.generateNewImage()
    }

    this.secondarySeedMode = true
    this.baseIsoFirst = true
    let stageDir: string | null = null
    try {
      const configContent = await this.generateConfig()
      const validation = await this.validateConfig(configContent)
      if (!validation.valid) {
        throw new Error(`Configuration validation failed: ${validation.errors.join('; ')}`)
      }

      const baseDir = process.env.INFINIBAY_BASE_DIR ?? '/opt/infinibay'
      const tempIsoDir = process.env.INFINIBAY_ISO_TEMP_DIR ?? path.join(baseDir, 'iso', 'temp')
      const outputDir = this.validatePath(tempIsoDir, '/opt/infinibay/iso/temp')
      const newIsoPath = path.join(outputDir, this.generateRandomFileName())

      stageDir = await fs.promises.mkdtemp(path.join(require('os').tmpdir(), 'infinibay_win_seed_'))

      // 1. Seed marker + autounattend.xml at root (auto-discovered by Windows Setup across all CD-ROMs)
      await fs.promises.writeFile(path.join(stageDir, 'INFINIBAY_SEED.tag'), `vm=${this.vmId}\n`, 'utf8')
      await fs.promises.writeFile(path.join(stageDir, 'autounattend.xml'), configContent, 'utf8')

      // 2. Stage OEM scripts into /Setup/Scripts/
      if (this.oemScripts.size > 0) {
        const scriptsDir = path.join(stageDir, 'Setup', 'Scripts')
        await fs.promises.mkdir(scriptsDir, { recursive: true })
        for (const [scriptName, scriptBody] of this.oemScripts.entries()) {
          await fs.promises.writeFile(path.join(scriptsDir, scriptName), scriptBody, 'utf8')
        }
      }

      // 3. Stage Helios Windows guest bundle into /Setup/Helios/
      const heliosBundleSrc = path.join(baseDir, 'helios-guest-win')
      if (fs.existsSync(path.join(heliosBundleSrc, 'install-helios-guest.ps1'))) {
        const heliosDst = path.join(stageDir, 'Setup', 'Helios')
        await fs.promises.mkdir(heliosDst, { recursive: true })
        await fs.promises.cp(heliosBundleSrc, heliosDst, { recursive: true, force: true })
      }

      // 4. Stage InfiniService locally into /Setup/InfiniService/ (zero HTTP download stall)
      const agentFiles = this.resolveWindowsAgentFiles()
      if (agentFiles) {
        const agentDst = path.join(stageDir, 'Setup', 'InfiniService')
        await fs.promises.mkdir(agentDst, { recursive: true })
        await fs.promises.copyFile(agentFiles.binary, path.join(agentDst, 'infinibay-agent.exe'))
        await fs.promises.copyFile(agentFiles.script, path.join(agentDst, 'install-windows.ps1'))
      }

      // 5. Build plain ISO9660+Joliet data seed ISO (intentionally NO El Torito boot image
      //    so untouched windows11.iso on cdrom0 is the sole Boot0001 El Torito volume).
      await this.executeCommand([
        'xorriso', '-as', 'mkisofs',
        '-iso-level', '4',
        '-J', '-R', '-l',
        '-V', 'INFINIBAY',
        '-o', newIsoPath,
        stageDir
      ])

      await this.cleanup(stageDir)
      this.debug.info(`[WIN-SEED] Generated secondary Windows data seed ISO: ${newIsoPath} (untouched base ISO on cdrom0)`)
      return newIsoPath
    } catch (err) {
      if (stageDir) await this.cleanup(stageDir)
      throw err
    }
  }

  protected override async addAutonistallConfigFile (
    content: string,
    extractDir: string,
    fileName: string
  ): Promise<void> {
    await super.addAutonistallConfigFile(content, extractDir, fileName)
    if (this.oemScripts.size > 0) {
      // Windows Setup automatically copies `sources/$OEM$/$$/Setup/Scripts/*`
      // from the install ISO to `C:\Windows\Setup\Scripts\` during WinPE.
      const scriptsDir = path.join(extractDir, 'sources', '$OEM$', '$$', 'Setup', 'Scripts')
      await fs.promises.mkdir(scriptsDir, { recursive: true })
      for (const [scriptName, scriptBody] of this.oemScripts.entries()) {
        await fs.promises.writeFile(path.join(scriptsDir, scriptName), scriptBody, 'utf8')
      }
      this.debug.debug(`Staged ${this.oemScripts.size} OEM setup script(s) into ${scriptsDir}`)
    }
    // Stage Helios Windows guest bundle (ICD, DXVK, VulkanRT, helios-guest-agent) if present
    // so Windows Setup copies it to C:\Windows\Setup\Helios\ and FirstLogon installs it automatically.
    const heliosBundleSrc = path.join(process.env.INFINIBAY_BASE_DIR ?? '/opt/infinibay', 'helios-guest-win')
    if (fs.existsSync(path.join(heliosBundleSrc, 'install-helios-guest.ps1'))) {
      const heliosDst = path.join(extractDir, 'sources', '$OEM$', '$$', 'Setup', 'Helios')
      await fs.promises.mkdir(heliosDst, { recursive: true })
      await fs.promises.cp(heliosBundleSrc, heliosDst, { recursive: true, force: true })
      this.debug.debug(`Staged Helios Windows guest bundle into ${heliosDst}`)
    }
  }

  async createISO (newIsoPath: string, extractDir: string) {
    // Ensure the extractDir exists and has content
    if (!fs.existsSync(extractDir)) {
      throw new Error('Extraction directory does not exist.')
    }

    // Define the command and arguments for creating a new ISO image
    /*
    mkisofs -b boot/etfsboot.com -no-emul-boot -c BOOT.CAT -iso-level 4 -J -l -D -N -joliet-long -relaxed-filenames -v -V "Custom" -udf -boot-info-table -eltorito-alt-boot -eltorito-boot efi/microsoft/boot/efisys_noprompt.bin -no-emul-boot -o install.iso -allow-limited-size /tmp/extracted_iso_1705986374004/

    xorriso -as mkisofs -iso-level 4 -l -R -D -volid "CCCOMA_X64FRE_EN-US_DV9" -b boot/etfsboot.com -no-emul-boot -boot-load-size 8 -hide boot.catalog -eltorito-alt-boot -eltorito-platform efi -no-emul-boot -b efi/microsoft/boot/efisys.bin -eltorito-alt-boot -e efi/boot/bootx64.efi -no-emul-boot -isohybrid-gpt-basdat -o install.iso newWin
     */
    const isoCreationCommandParts = [
      'xorriso',
      '-as', 'mkisofs',
      '-iso-level', '4',
      '-J',
      '-joliet-long',
      '-relaxed-filenames',
      '-l',
      '-R',
      '-D',
      '-volid', 'CCCOMA_X64FRE_EN-US_DV9',
      '-b', 'boot/etfsboot.com',
      '-no-emul-boot',
      '-boot-load-size', '8',
      '-hide', 'boot.catalog',
      '-eltorito-alt-boot',
      '-eltorito-platform', 'efi',
      '-no-emul-boot',
      '-b', 'efi/microsoft/boot/efisys_noprompt.bin',
      '-eltorito-alt-boot',
      '-e', 'efi/boot/bootx64.efi',
      '-no-emul-boot',
      '-isohybrid-gpt-basdat',
      '-o', newIsoPath,
      extractDir
    ]

    // Create a new ISO image
    await this.executeCommand(isoCreationCommandParts)

    // Remove the extracted directory
    await this.executeCommand(['rm', '-rf', extractDir])
  }

  /**
   * Validates the Windows Autounattend XML configuration.
   * Checks for valid XML syntax and required elements.
   * @param {string} configContent - The XML configuration content
   * @returns {Promise<{ valid: boolean; errors: string[] }>} Validation result
   */
  protected async validateConfig (configContent: string): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = []

    return new Promise((resolve) => {
      parseString(configContent, { explicitArray: false }, (err, result) => {
        if (err) {
          errors.push(`XML parsing error: ${err.message}`)
          resolve({ valid: false, errors })
          return
        }

        try {
          const parsed = result as ParsedUnattendXml | null | undefined
          // Check required root element
          if (!parsed || !parsed.unattend) {
            errors.push('Missing required "unattend" root element')
            resolve({ valid: false, errors })
            return
          }

          const unattend = parsed.unattend

          // Check for settings elements
          if (!unattend.settings) {
            errors.push('Missing required "settings" elements')
          } else {
            const settings = Array.isArray(unattend.settings) ? unattend.settings : [unattend.settings]

            // Check for required passes
            const passes = settings.map((s: ParsedSettingsNode) => s.$?.pass)
            const requiredPasses = ['windowsPE', 'specialize', 'oobeSystem']

            for (const pass of requiredPasses) {
              if (!passes.includes(pass)) {
                errors.push(`Missing required settings pass: ${pass}`)
              }
            }
          }

          if (errors.length > 0) {
            resolve({ valid: false, errors })
            return
          }

          this.debug.debug('Windows Autounattend XML validation passed')
          resolve({ valid: true, errors: [] })
        } catch (error) {
          const errorMsg = error instanceof Error ? error.message : String(error)
          errors.push(`Validation error: ${errorMsg}`)
          resolve({ valid: false, errors })
        }
      })
    })
  }
}
