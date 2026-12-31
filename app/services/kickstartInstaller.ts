import { Application } from '@prisma/client'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { Eta } from 'eta'

import { UnattendedManagerBase } from './unattendedManagerBase'
import { type OsProfile } from './install/osProfiles'
import { assertValidAutoinstallUsername } from './install/usernameValidation'
import { deriveVmSecret } from './socket-watcher/AgentMessageSigner'
import { buildInstallLogUrl } from './installLogs/InstallLogService'
import { buildFat16EfiImage } from './install/efiFatBuilder'

/**
 * KickstartInstaller is a class that extends UnattendedManagerBase.
 * It is used to generate a Kickstart configuration file for unattended Red Hat installations.
 * The class takes a username, password, and a list of applications as parameters.
 * It generates a configuration file that includes the user credentials and the post-installation scripts for the applications (TODO).
 *
 * Usage:
 * const unattendedManager = new KickstartInstaller(username, password, applications);
 * const config = unattendedManager.generateConfig();
 *
 * Locale/Keyboard/Timezone Configuration:
 * - locale: Language and country code with optional encoding (e.g., 'en_US', 'es_ES', 'en_US.UTF-8')
 * - keyboard: X keyboard layout (e.g., 'us', 'uk', 'es', 'fr', 'de', 'br')
 * - timezone: IANA timezone (e.g., 'America/New_York', 'Europe/Madrid', 'UTC')
 *
 * For more information on Kickstart installations, refer to the Red Hat documentation:
 * https://access.redhat.com/documentation/en-us/red_hat_enterprise_linux/7/html/installation_guide/chap-kickstart-installations
 * https://docs.fedoraproject.org/en-US/fedora/latest/install-guide/appendixes/Kickstart_Syntax_Reference/
 */

export class KickstartInstaller extends UnattendedManagerBase {
  private username: string
  private password: string
  private applications: Application[]
  private scripts: any[] = []
  private vmId: string = ''
  private locale: string
  private keyboard: string
  private timezone: string
  // protected debug: Logger = logger.child({ module: 'unattended-redhat-manager' });

  private readonly osProfile?: OsProfile

  constructor (
    username: string,
    password: string,
    applications: Application[],
    vmId?: string,
    locale?: string,
    keyboard?: string,
    timezone?: string,
    opts: { osProfile?: OsProfile; scripts?: any[] } = {}
  ) {
    super()
    this.debug.debug('Initializing KickstartInstaller')
    if (!username || !password) {
      this.debug.error('Username and password are required')
      throw new Error('Username and password are required')
    }
    this.osProfile = opts.osProfile
    this.scripts = Array.isArray(opts.scripts) ? opts.scripts : []
    // RHEL-family ISO (fedora / rhel / rocky / alma / centos): name by family.
    const family = opts.osProfile?.family === 'rhel' ? 'rhel' : 'fedora'
    this.isoPath = path.join(path.join(process.env.INFINIBAY_BASE_DIR ?? '/opt/infinibay', 'iso'), `${family}.iso`)
    this.username = assertValidAutoinstallUsername(username, opts.osProfile?.id ?? family)
    // Reject passwords that could break out of the double-quoted `--password="..."`
    // argument or inject extra directives into the line-oriented Kickstart file.
    this.password = this.validatePasswordStrict(password)
    this.applications = applications
    this.vmId = vmId || ''

    // Store locale as-is, defaulting to en_US.UTF-8
    this.locale = locale || 'en_US.UTF-8'

    this.keyboard = keyboard || 'us'
    this.timezone = timezone || 'UTC'
    this.configFileName = 'ks.cfg'
    this.debug.debug(`KickstartInstaller initialized with locale=${this.locale}, keyboard=${this.keyboard}, timezone=${this.timezone}`)
  }

  /**
   * Rejects passwords that could break out of the double-quoted `--password="..."`
   * argument in the Kickstart `user` directive (redhat_kickstart.cfg.eta:58) or inject
   * extra Kickstart directives. Kickstart is line-oriented and the value is rendered
   * unescaped (autoEscape:false), so an embedded newline/control char would terminate the
   * directive line and start attacker-chosen directives (%pre/%post run as root by Anaconda),
   * and an embedded double-quote would break out of the quoted argument. We fail the create
   * cleanly rather than emit a broken/injected ks.cfg — parity with validateUsernameStrict().
   */
  private validatePasswordStrict (password: string): string {
    const p = String(password ?? '')
    // eslint-disable-next-line no-control-regex
    if (p.length < 1 || p.length > 128 || /[\x00-\x1f\x7f"]/.test(p)) {
      throw new Error('Invalid password for unattended install (no control characters or double-quotes; 1-128 chars)')
    }
    return p
  }

  async generateConfig (): Promise<string> {
    this.debug.debug('Generating RedHat kickstart configuration')

    // Validate locale format (xx_XX with optional encoding suffix like .UTF-8)
    if (!/^[a-z]{2}_[A-Z]{2}(\.[A-Za-z0-9-]+)?$/.test(this.locale)) {
      this.debug.warn(`Invalid locale format: ${this.locale}, using default: en_US.UTF-8`)
      this.locale = 'en_US.UTF-8'
    }

    // Validate keyboard layout (2-3 lowercase characters)
    if (!/^[a-z]{2,3}$/.test(this.keyboard)) {
      this.debug.warn(`Invalid keyboard layout: ${this.keyboard}, using default: us`)
      this.keyboard = 'us'
    }

    // Validate timezone format (IANA zone, e.g. 'America/New_York', 'Europe/Madrid', 'UTC').
    // The anchored pattern rejects newlines/whitespace/control chars, so it prevents Kickstart
    // directive injection at redhat_kickstart.cfg.eta ('timezone <%= it.timezone %>' is rendered
    // unescaped) and also subsumes the previous non-empty check. Falls back to the default,
    // matching the locale/keyboard handling above.
    if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(this.timezone)) {
      this.debug.warn(`Invalid timezone: ${this.timezone}, using default: UTC`)
      this.timezone = 'UTC'
    }

    this.debug.debug(`Validated configuration: locale=${this.locale}, keyboard=${this.keyboard}, timezone=${this.timezone}`)

    const installLogUrl = this.vmId ? buildInstallLogUrl(this.vmId) : ''
    const applicationsPostCommands = await this.generateApplicationsConfig()
    const infiniServicePostCommands = this.generateInfiniServiceConfig(installLogUrl)
    const heliosPostCommands = this.generateHeliosLinuxConfig(installLogUrl)
    const fedoraVersion = await this.extractFedoraVersionFromISO()
    this.debug.debug(`Applications, InfiniService, and Helios post commands generated (Fedora ${fedoraVersion})`)

    // Initialize Eta template engine
    // IMPORTANT: autoEscape must be false for shell scripts (we don't want HTML escaping)
    const eta = new Eta({
      views: path.join(process.env.INFINIBAY_BASE_DIR ?? path.join(__dirname, '..'), 'templates'),
      cache: true,
      autoEscape: false
    })

    try {
      const templatePath = path.join(__dirname, '../templates/redhat_kickstart.cfg.eta')
      const templateContent = fs.readFileSync(templatePath, 'utf8')

      // Render the template with our data
      const renderedConfig = eta.renderString(templateContent, {
        username: this.username,
        password: this.password,
        locale: this.locale,
        keyboard: this.keyboard,
        timezone: this.timezone,
        fedoraVersion,
        applicationsPostCommands,
        infiniServicePostCommands,
        heliosPostCommands,
        installLogUrl
      })

      this.debug.debug('RedHat kickstart configuration generated successfully')
      return renderedConfig
    } catch (error) {
      this.debug.error(`Failed to render RedHat kickstart template: ${error}`)
      throw error
    }
  }

  public async generateApplicationsConfig (): Promise<string> {
    const hasApps = Array.isArray(this.applications) && this.applications.length > 0
    const hasScripts = Array.isArray(this.scripts) && this.scripts.length > 0
    if (!hasApps && !hasScripts) {
      return ''
    }

    // Filter applications compatible with RedHat/Fedora
    const redHatApps = (this.applications || []).filter(app =>
      app.os.includes('redhat') || app.os.includes('fedora')
    )
    const linuxScripts = (this.scripts || []).filter((s: any) => {
      const target = String(s?.targetOs || s?.os || 'linux').toLowerCase()
      return !target.includes('windows') && typeof s?.content === 'string' && s.content.trim().length > 0
    })

    if (redHatApps.length === 0 && linuxScripts.length === 0) {
      return ''
    }

    let postInstallScript = '%post --log=/root/ks-post-apps.log\n'
    postInstallScript += 'echo "Starting application & first-boot script provisioning..."\n\n'

    let hasCommands = false

    const bashSingleQuote = (value: unknown): string => `'${String(value ?? '').replace(/'/g, "'\\''")}'`

    redHatApps.forEach(app => {
      // installCommand is an object with OS keys (windows, ubuntu, fedora), not an array
      const installCommands = app.installCommand as Record<string, string>
      const fedoraCommand = installCommands?.fedora || installCommands?.redhat

      if (fedoraCommand) {
        hasCommands = true
        let parsedCommand = fedoraCommand
        if (app.parameters && typeof app.parameters === 'object' && !Array.isArray(app.parameters)) {
          for (const [key, value] of Object.entries(app.parameters as Record<string, unknown>)) {
            parsedCommand = parsedCommand.split(`{{${key}}}`).join(String(value))
          }
        }
        const safeNameArg = bashSingleQuote(app.name)
        postInstallScript += `echo "Installing "${safeNameArg}"..."\n`
        postInstallScript += `${parsedCommand} || echo "Failed to install "${safeNameArg}\n\n`
      }
    })

    if (linuxScripts.length > 0) {
      hasCommands = true
      postInstallScript += 'mkdir -p /opt/infinibay/firstboot-scripts\n'
      linuxScripts.forEach((script: any, idx: number) => {
        const safeName = String(script.name || `script-${idx}`).replace(/[^a-zA-Z0-9._-]/g, '_')
        const b64 = Buffer.from(String(script.content), 'utf8').toString('base64')
        const dest = `/opt/infinibay/firstboot-scripts/${String(idx).padStart(2, '0')}-${safeName}.sh`
        postInstallScript += `echo "Running first-boot script ${safeName}..."\n`
        postInstallScript += `echo "${b64}" | base64 -d > "${dest}" && chmod +x "${dest}" && bash "${dest}" || echo "Script ${safeName} exited non-zero"\n\n`
      })
    }

    if (!hasCommands) {
      postInstallScript += 'echo "No compatible applications found or install commands missing."\n'
    }

    postInstallScript += 'echo "Application & script provisioning finished."\n'
    postInstallScript += '%end\n'

    return postInstallScript
  }

  /**
   * Generates post-install commands to install InfiniService on RedHat/Fedora.
   * Downloads the binary and installation script from the backend server.
   * Includes network waiting and retry logic similar to Ubuntu implementation.
   *
   * @returns Post-install script for InfiniService installation
   */
  private generateInfiniServiceConfig (installLogUrl: string = ''): string {
    const backendPort = process.env.PORT || '4000'
    // Fallback ONLY. The real backend host is resolved at runtime inside the guest as
    // its default gateway (see the %post script below) - APP_HOST is the host's LAN IP
    // and is NOT routable from the VM's isolated department network (it times out).
    const fallbackHost = process.env.APP_HOST || 'localhost'

    // Per-VM HMAC secret (hex) for the installer's root-only EnvironmentFile.
    const agentSecret = deriveVmSecret(this.vmId)
    const agentSecretExport = agentSecret
      ? `export INFINISERVICE_SHARED_SECRET='${agentSecret}'`
      : '# INFINISERVICE_SHARED_SECRET not provisioned (no master secret); agent will run LOCKED'

    const reportHelper = installLogUrl
      ? `report_install_log() {
    local phase="\$1"
    local message="\$2"
    local level="\${3:-info}"
    curl -fsS --connect-timeout 3 --max-time 5 -X POST -H "Content-Type: application/json" \\
      -d "{\\"phase\\":\\"\${phase}\\",\\"level\\":\\"\${level}\\",\\"source\\":\\"fedora\\",\\"message\\":\\"\${message}\\"}" \\
      "${installLogUrl}" >/dev/null 2>&1 || true
}`
      : 'report_install_log() { :; }'

    // Build a robust post-install script that installs a reusable bootstrap script +
    // first-boot systemd retry unit, then runs it immediately in %post as a fast path.
    const postInstallScript = `%post --log=/root/infiniservice-install.log
${reportHelper}
report_install_log "infiniservice" "Starting InfiniService installation" "info"
echo "=== Starting InfiniService Installation ==="
echo "Timestamp: $(date)"
echo "VM ID: ${this.vmId}"

cat > /usr/local/bin/infinibay-install-infiniservice.sh << 'INFINISERVICE_BOOTSTRAP_EOF'
#!/bin/bash
set -o pipefail

LOG_FILE="/var/log/infiniservice_install.log"
log_msg() {
    echo "$(date '+%Y-%m-%d %H:%M:%S') - $1" | tee -a "$LOG_FILE"
}

if [ -x /opt/infiniservice/infiniservice ] && [ -f /etc/systemd/system/infiniservice.service ]; then
    log_msg "InfiniService already installed; ensuring service is enabled/active"
    systemctl enable infiniservice.service 2>/dev/null || true
    if [ -d /run/systemd/system ]; then
        systemctl start infiniservice.service 2>/dev/null || true
        systemctl disable infiniservice-install.service 2>/dev/null || true
    fi
    exit 0
fi

GW="$(ip route 2>/dev/null | awk '/^default/{print $3; exit}')"
BACKEND_HOST="\${GW:-${fallbackHost}}"
BASE_URL="http://\${BACKEND_HOST}:${backendPort}"
log_msg "Backend URL: $BASE_URL (gateway=\${GW:-none})"

wait_for_network() {
    local max_attempts=\${1:-30}
    local delay=\${2:-2}
    for attempt in $(seq 1 $max_attempts); do
        if ip -4 addr show scope global | grep -q "inet "; then
            if getent hosts "$BACKEND_HOST" >/dev/null 2>&1 || ping -c 1 -W 2 "$BACKEND_HOST" >/dev/null 2>&1 || ping -c 1 -W 2 8.8.8.8 >/dev/null 2>&1; then
                log_msg "Network connectivity confirmed (attempt $attempt)"
                return 0
            fi
        fi
        sleep "$delay"
    done
    log_msg "Network connectivity check failed after $max_attempts attempts"
    return 1
}

download_with_retry() {
    local url="$1"
    local output="$2"
    local description="$3"
    local max_retries=5
    local retry_delay=3
    for attempt in $(seq 1 $max_retries); do
        log_msg "Downloading $description (attempt $attempt/$max_retries)..."
        if curl -f -s --connect-timeout 10 --max-time 120 -o "$output" "$url"; then
            log_msg "[OK] Downloaded $description"
            return 0
        fi
        sleep "$retry_delay"
    done
    log_msg "[FAIL] Failed to download $description"
    return 1
}

if ! wait_for_network 30 2; then
    exit 1
fi

mkdir -p /tmp/infiniservice
cd /tmp/infiniservice || exit 1

if ! download_with_retry "\${BASE_URL}/infiniservice/linux/binary" "infiniservice" "InfiniService binary"; then
    cd / && rm -rf /tmp/infiniservice
    exit 1
fi

if ! download_with_retry "\${BASE_URL}/infiniservice/linux/script" "install-linux.sh" "InfiniService installation script"; then
    cd / && rm -rf /tmp/infiniservice
    exit 1
fi

chmod +x infiniservice install-linux.sh

${agentSecretExport}

log_msg "Installing InfiniService with VM ID: ${this.vmId}"
if ./install-linux.sh normal "${this.vmId}" >>"$LOG_FILE" 2>&1; then
    log_msg "[OK] InfiniService installed successfully"
    cd / && rm -rf /tmp/infiniservice
    if [ -d /run/systemd/system ]; then
        systemctl disable infiniservice-install.service 2>/dev/null || true
    fi
    exit 0
else
    log_msg "[FAIL] install-linux.sh returned non-zero"
    cd / && rm -rf /tmp/infiniservice
    exit 1
fi
INFINISERVICE_BOOTSTRAP_EOF
chmod 700 /usr/local/bin/infinibay-install-infiniservice.sh

cat > /etc/systemd/system/infiniservice-install.service << 'INFINISERVICE_UNIT_EOF'
[Unit]
Description=Install Infinibay InfiniService agent (first boot fallback)
After=network-online.target
Wants=network-online.target
ConditionPathExists=/usr/local/bin/infinibay-install-infiniservice.sh

[Service]
Type=oneshot
ExecStart=/usr/local/bin/infinibay-install-infiniservice.sh
TimeoutStartSec=300

[Install]
WantedBy=multi-user.target
INFINISERVICE_UNIT_EOF

restorecon -F /usr/local/bin/infinibay-install-infiniservice.sh /etc/systemd/system/infiniservice-install.service 2>/dev/null || true
systemctl enable infiniservice-install.service || true

# Fast path: attempt install right now inside Anaconda %post (non-fatal; first-boot unit retries on failure).
if /usr/local/bin/infinibay-install-infiniservice.sh; then
    echo "[OK] InfiniService installed in %post"
    systemctl disable infiniservice-install.service 2>/dev/null || true
    rm -f /usr/local/bin/infinibay-install-infiniservice.sh
    report_install_log "infiniservice" "InfiniService installed successfully" "info"
else
    echo "[WARN] InfiniService install in %post failed; first-boot service will retry"
    report_install_log "infiniservice" "InfiniService install deferred to first boot" "warn"
fi

echo "=== InfiniService Installation Section Completed ==="
%end
`

    return postInstallScript
  }

  /**
   * Generates a Kickstart %post section that installs InfiniGPU branding/CLI
   * (`99-infinigpu.hwdb`, `/usr/local/bin/infinigpu-smi`) and a first-boot systemd
   * oneshot (`helios-guest-install.service`) that detects an attached Helios ivshmem
   * BAR2 device (`1af4:1110`), downloads `helios-guest-linux.tar.gz` from the backend,
   * and runs `install-helios-guest.sh --user <username> --global-zink`.
   *
   * Running Helios installation on first boot (rather than inside the Anaconda chroot)
   * ensures `uname -r` matches the installed Fedora kernel so DKMS builds `helios_shm.ko`
   * against the exact running kernel headers and `helios-guest-agent.service` starts live.
   */
  private generateHeliosLinuxConfig (installLogUrl: string = ''): string {
    const backendPort = process.env.PORT || '4000'
    const fallbackHost = process.env.APP_HOST || 'localhost'
    const safeUser = this.username.replace(/'/g, "'\\''")

    const reportHelper = installLogUrl
      ? `report_install_log() {
    local phase="\$1"
    local message="\$2"
    local level="\${3:-info}"
    curl -fsS --connect-timeout 3 --max-time 5 -X POST -H "Content-Type: application/json" \\
      -d "{\\"phase\\":\\"\${phase}\\",\\"level\\":\\"\${level}\\",\\"source\\":\\"fedora\\",\\"message\\":\\"\${message}\\"}" \\
      "${installLogUrl}" >/dev/null 2>&1 || true
}`
      : 'report_install_log() { :; }'

    return `%post --log=/root/helios-setup.log
echo "=== Configuring InfiniGPU branding & Helios Linux first-boot installer ==="

# InfiniGPU PCI hwdb branding & infinigpu-smi CLI (parity with Ubuntu post_install)
mkdir -p /etc/udev/hwdb.d
cat > /etc/udev/hwdb.d/99-infinigpu.hwdb << 'HWDB_EOF'
# Infinibay InfiniGPU PCI branding override
pci:v00001AF4d00001050*
 ID_VENDOR_FROM_DATABASE=Infinibay
 ID_MODEL_FROM_DATABASE=InfiniGPU Shared Accelerator
HWDB_EOF
systemd-hwdb update 2>/dev/null || udevadm hwdb --update 2>/dev/null || true

cat > /usr/local/bin/infinigpu-smi << 'SMI_EOF'
#!/usr/bin/env python3
import json, os, subprocess, sys, urllib.request
def gw():
    try:
        out = subprocess.check_output(["ip", "route", "show", "default"], text=True)
        p = out.split()
        return p[p.index("via") + 1] if "via" in p else "127.0.0.1"
    except Exception:
        return "127.0.0.1"
url = os.environ.get("INFINIGPU_HOST_HTTP_URL", "").strip()
if not url:
    h = os.environ.get("INFINIGPU_HOST", "").split(":")[0] or gw()
    url = f"http://{h}:9444/telemetry"
elif not url.endswith("/telemetry"):
    url = url.rstrip("/") + "/telemetry"
data = json.loads(urllib.request.urlopen(url, timeout=3).read().decode())
if "--json" in sys.argv:
    print(json.dumps(data, indent=2)); sys.exit(0)
print("ID | GPU Model                | VRAM Used / Usable   | Util | Temp | VMs")
for g in data.get("gpus", []):
    u = g.get("vram_usable_mb") or g.get("vram_total_mb", 0)
    print(f"{g.get('gpu_index',0):<2} | {str(g.get('name','InfiniGPU'))[:24]:<24} | {g.get('vram_used_mb',0)/1024:.1f} / {u/1024:.1f} GiB      | {g.get('utilization_pct',0):>3}% | {g.get('temperature_c',0):>3}C | {g.get('active_vms',0)}/{g.get('max_vms',0)}")
SMI_EOF
chmod 755 /usr/local/bin/infinigpu-smi

cat > /usr/local/bin/infinibay-install-helios.sh << 'HELIOS_INSTALL_EOF'
#!/bin/bash
set -o pipefail

LOG_FILE="/var/log/helios_guest_install.log"
log_message() {
    echo "$(date '+%Y-%m-%d %H:%M:%S') - $1" | tee -a "$LOG_FILE"
}
${reportHelper}

# Only install when a Helios ivshmem BAR2 device (PCI 1af4:1110) is present, so
# non-GPU VMs skip cleanly without altering their Vulkan/GL stack.
if ! grep -rqi "0x1110" /sys/bus/pci/devices/*/device 2>/dev/null; then
    log_message "No Helios ivshmem device (1af4:1110) detected; skipping Helios guest install"
    systemctl disable helios-guest-install.service 2>/dev/null || true
    exit 0
fi

GW="$(ip route 2>/dev/null | awk '/^default/{print $3; exit}')"
BACKEND_HOST="\${GW:-${fallbackHost}}"
BASE_URL="http://\${BACKEND_HOST}:${backendPort}"
URL="\${BASE_URL}/helios/guest-linux/helios-guest-linux.tar.gz"
log_message "=== Starting Helios Linux guest installation from $URL ==="
report_install_log "gpu" "Installing Helios Linux GPU guest stack" "info"

mkdir -p /tmp/helios-guest-install
cd /tmp/helios-guest-install || exit 1

DOWNLOADED=0
for attempt in 1 2 3 4 5; do
    if curl -fsS --connect-timeout 10 --max-time 180 -o helios-guest-linux.tar.gz "$URL" 2>>"$LOG_FILE"; then
        DOWNLOADED=1
        break
    fi
    log_message "[WARN] download attempt $attempt failed; retrying..."
    sleep $((attempt * 3))
done

if [ "$DOWNLOADED" -ne 1 ]; then
    log_message "[FAIL] could not download helios-guest-linux.tar.gz"
    report_install_log "gpu" "Failed to download Helios Linux guest bundle" "warn"
    exit 1
fi

tar -xzf helios-guest-linux.tar.gz >>"$LOG_FILE" 2>&1 || exit 1
INSTALLER="$(find . -maxdepth 3 -name install-helios-guest.sh | head -n 1)"
if [ -z "$INSTALLER" ]; then
    log_message "[FAIL] install-helios-guest.sh not found in bundle"
    exit 1
fi
chmod +x "$INSTALLER"

if "$INSTALLER" --user '${safeUser}' --global-zink >>"$LOG_FILE" 2>&1; then
    log_message "[OK] Helios Linux guest stack installed"
    modprobe helios_shm 2>/dev/null || true
    log_message "[CHECK] helios-guest-agent=$(systemctl is-active helios-guest-agent.service 2>/dev/null || echo inactive) shm_dev=$(test -e /dev/helios-shm0 && echo present || echo missing) zink=$(find /usr/lib64 /usr/lib -name 'zink_dri.so' 2>/dev/null | head -n 1 || echo missing)"
    report_install_log "gpu" "Helios Linux GPU guest stack installed successfully" "info"
else
    log_message "[FAIL] install-helios-guest.sh failed"
    report_install_log "gpu" "Helios Linux GPU guest installation failed" "warn"
    exit 1
fi

cd /
rm -rf /tmp/helios-guest-install
systemctl disable helios-guest-install.service 2>/dev/null || true
log_message "=== Helios Linux guest installation completed ==="
HELIOS_INSTALL_EOF
chmod 755 /usr/local/bin/infinibay-install-helios.sh

cat > /etc/systemd/system/helios-guest-install.service << 'HELIOS_UNIT_EOF'
[Unit]
Description=Install Infinibay Helios Linux GPU guest stack (first boot)
After=network-online.target
Wants=network-online.target
Before=display-manager.service graphical.target
ConditionPathExists=/usr/local/bin/infinibay-install-helios.sh

[Service]
Type=oneshot
ExecStart=/usr/local/bin/infinibay-install-helios.sh
TimeoutStartSec=900

[Install]
WantedBy=multi-user.target
HELIOS_UNIT_EOF

restorecon -F /usr/local/bin/infinigpu-smi /usr/local/bin/infinibay-install-helios.sh /etc/systemd/system/helios-guest-install.service 2>/dev/null || true
systemctl enable helios-guest-install.service || true
echo "=== Helios first-boot installer configured ==="
%end
`
  }

  /**
   * Extracts the Fedora version number from the ISO's Volume ID.
   * Volume ID format: "Fedora-E-dvd-x86_64-43" or "Fedora-S-dvd-x86_64-43"
   *
   * @returns The Fedora version number (e.g., "43", "41")
   */
  private async extractFedoraVersionFromISO (): Promise<string> {
    // The version feeds the netinstall mirrorlist (`repo=fedora-<version>`). We must
    // NOT invent a placeholder on failure: a bogus id like `fedora-99` returns zero
    // mirrors and anaconda aborts mid-install with "failed to set up installation
    // source" — a cryptic runtime failure that is far harder to trace than failing
    // the ISO build right here with an actionable message.
    this.debug.debug(`[ISO] Extracting Fedora version from: ${this.isoPath}`)

    let volIdOutput: string
    try {
      volIdOutput = await this.executeCommand(['isoinfo', '-d', '-i', this.isoPath as string]) as string
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error)
      throw new Error(
        `Could not read the Fedora ISO Volume ID (${errorMsg}). The netinstall ` +
        `mirrorlist needs the Fedora version. Ensure 'isoinfo' (genisoimage/cdrkit) ` +
        `is installed on the host that generates the unattended ISO.`
      )
    }

    // Match 'Volume id: ...' and extract the version number at the end
    // Examples: "Fedora-E-dvd-x86_64-43", "Fedora-S-dvd-x86_64-41", "Fedora-WS-Live-x86_64-40"
    const volumeId = volIdOutput.match(/Volume id:\s*(.*)/m)?.[1]?.trim()
    this.debug.debug(`[ISO] Volume ID: ${volumeId ?? '(not found)'}`)

    // Extract version number (last number in the Volume ID)
    const version = volumeId?.match(/-(\d+)$/)?.[1]
    if (!version) {
      throw new Error(
        `Could not parse a Fedora version from the ISO Volume ID ${JSON.stringify(volumeId ?? null)} ` +
        `(expected a trailing number like 'Fedora-E-dvd-x86_64-43'). A pre-release/Rawhide ISO ` +
        `has no numeric version and is not supported by the netinstall mirrorlist path.`
      )
    }

    this.debug.debug(`[ISO] Detected Fedora version: ${version}`)
    return version
  }

  /**
   * Builds the Anaconda kernel boot arguments for locating ks.cfg and stage2.
   * Prefers `hd:LABEL=<escapedVolumeId>` when a Volume ID is known (matching Fedora's
   * native grub.cfg and working regardless of whether the ISO is attached as /dev/sr0
   * or a block device), falling back to `cdrom` when no Volume ID is provided.
   */
  private buildKickstartBootArgs (volumeId?: string): string {
    const trimmed = volumeId?.trim()
    if (trimmed) {
      const escapedLabel = trimmed.replace(/ /g, '\\x20')
      return `inst.ks=hd:LABEL=${escapedLabel}:/ks.cfg inst.stage2=hd:LABEL=${escapedLabel}`
    }
    return 'inst.ks=cdrom:/ks.cfg inst.stage2=cdrom'
  }

  /**
   * Modifies the GRUB configuration file to add Kickstart parameters, force default entry 0,
   * and lower timeout to 3s for automatic boot.
   *
   * @param grubCfgPath - Path to the grub.cfg file.
   * @param volumeId - Optional ISO Volume ID for hd:LABEL= boot arguments.
   */
  private async modifyGrubConfigForKickstart (grubCfgPath: string, volumeId?: string): Promise<void> {
    this.debug.debug(`Attempting to modify GRUB config for Kickstart: ${grubCfgPath}`)
    try {
      let content = await fs.promises.readFile(grubCfgPath, 'utf-8')
      const ksBootArgs = this.buildKickstartBootArgs(volumeId)

      // Add inst.ks parameter to linux/linuxefi lines
      // Regex to find linux/linuxefi lines, capturing indentation and the rest of the line
      const linuxLineRegex = /^(\s*)(linux|linuxefi)(\s+.*)$/gm
      let modified = false

      content = content.replace(linuxLineRegex, (match, indent, command, args) => {
        // Remove any existing inst.ks= parameter (we'll add the correct one)
        let cleanedArgs = args.replace(/\s+inst\.ks=[^\s]*/g, '')
        // Remove any existing inst.stage2= parameter (we'll add the correct one)
        cleanedArgs = cleanedArgs.replace(/\s+inst\.stage2=[^\s]*/g, '')
        // Remove rd.live.check (integrity check - slows boot)
        cleanedArgs = cleanedArgs.replace(/\s+rd\.live\.check/g, '')
        // Clean up any double spaces
        cleanedArgs = cleanedArgs.replace(/\s+/g, ' ').trimEnd()

        const modifiedLine = `${indent}${command}${cleanedArgs} ${ksBootArgs}`
        this.debug.debug(`[GRUB] Modifying line: ${match.trim()} -> ${modifiedLine.trim()}`)
        modified = true
        return modifiedLine
      })

      // Force default="0" ("Install Fedora") instead of Fedora's default "1" ("Test this media & install")
      const defaultRegex = /^\s*set\s+default\s*=\s*["']?\d+["']?\s*$/gm
      if (defaultRegex.test(content)) {
        content = content.replace(defaultRegex, (match) => {
          const indent = match.match(/^\s*/)?.[0] || ''
          this.debug.debug(`Changing GRUB default: ${match.trim()} -> ${indent}set default="0"`)
          modified = true
          return `${indent}set default="0"`
        })
      }

      // Set GRUB timeout to 3 seconds for automatic boot
      const timeoutRegex = /^\s*set\s+timeout\s*=\s*\d+\s*$/gm
      if (timeoutRegex.test(content)) {
        // Replace existing timeout setting
        content = content.replace(timeoutRegex, (match) => {
          const indent = match.match(/^\s*/)?.[0] || ''
          this.debug.debug(`Changing GRUB timeout: ${match.trim()} -> ${indent}set timeout=3`)
          modified = true
          return `${indent}set timeout=3`
        })
      } else {
        // Add timeout setting if not found
        const lines = content.split('\n')
        let insertIndex = 0

        for (let i = 0; i < Math.min(10, lines.length); i++) {
          if (lines[i].trim().startsWith('set ')) {
            insertIndex = i + 1
          }
        }

        lines.splice(insertIndex, 0, 'set timeout=3')
        content = lines.join('\n')
        this.debug.debug(`Added GRUB timeout setting at line ${insertIndex + 1}: set timeout=3`)
        modified = true
      }

      if (modified) {
        await fs.promises.writeFile(grubCfgPath, content, 'utf-8')
        this.debug.debug(`Successfully modified GRUB config: ${grubCfgPath}`)

        // Log modified lines for debugging
        const modifiedLines = content.split('\n').filter(line =>
          line.includes('inst.ks=') || line.includes('inst.stage2=')
        )
        this.debug.debug(`[GRUB] Modified ${modifiedLines.length} boot entries with kickstart parameters`)
        modifiedLines.forEach((line, idx) => {
          this.debug.debug(`[GRUB] Entry ${idx + 1}: ${line.trim()}`)
        })
      } else {
        this.debug.debug('warning', `No suitable linux/linuxefi lines found or modified in ${grubCfgPath}`)
      }
    } catch (error) {
      this.debug.error(`Failed to modify GRUB config ${grubCfgPath}: ${error}`)
    }
  }

  /**
   * Modifies the isolinux configuration file to add Kickstart parameters for BIOS boot.
   *
   * @param isolinuxCfgPath - Path to the isolinux.cfg file.
   * @param volumeId - Optional ISO Volume ID for hd:LABEL= boot arguments.
   */
  private async modifyIsolinuxConfigForKickstart (isolinuxCfgPath: string, volumeId?: string): Promise<void> {
    this.debug.debug(`[ISOLINUX] Attempting to modify isolinux config: ${isolinuxCfgPath}`)
    try {
      let content = await fs.promises.readFile(isolinuxCfgPath, 'utf-8')
      const ksBootArgs = this.buildKickstartBootArgs(volumeId)

      // Add ks parameter to append lines
      const appendLineRegex = /^(\s*)(append)(\s+.*)$/gm
      let modified = false

      content = content.replace(appendLineRegex, (match, indent, command, args) => {
        // Remove any existing ks= or inst.ks= parameter (we'll add the correct one)
        let cleanedArgs = args.replace(/\s+ks=[^\s]*/g, '')
        cleanedArgs = cleanedArgs.replace(/\s+inst\.ks=[^\s]*/g, '')
        // Remove any existing inst.stage2= parameter (we'll add the correct one)
        cleanedArgs = cleanedArgs.replace(/\s+inst\.stage2=[^\s]*/g, '')
        // Remove rd.live.check (integrity check - slows boot)
        cleanedArgs = cleanedArgs.replace(/\s+rd\.live\.check/g, '')
        // Clean up any double spaces
        cleanedArgs = cleanedArgs.replace(/\s+/g, ' ').trimEnd()

        const modifiedLine = `${indent}${command}${cleanedArgs} ${ksBootArgs}`
        this.debug.debug(`[ISOLINUX] Modifying line: ${match.trim()} -> ${modifiedLine.trim()}`)
        modified = true
        return modifiedLine
      })

      if (modified) {
        await fs.promises.writeFile(isolinuxCfgPath, content, 'utf-8')
        this.debug.debug(`[ISOLINUX] Successfully modified isolinux config: ${isolinuxCfgPath}`)

        const modifiedLines = content.split('\n').filter(line =>
          line.includes('inst.ks=') || line.includes('inst.stage2=')
        )
        this.debug.debug(`[ISOLINUX] Modified ${modifiedLines.length} boot entries with kickstart parameters`)
        modifiedLines.forEach((line, idx) => {
          this.debug.debug(`[ISOLINUX] Entry ${idx + 1}: ${line.trim()}`)
        })
      } else {
        this.debug.debug('warning', `[ISOLINUX] No suitable append lines found or modified in ${isolinuxCfgPath}`)
      }
    } catch (error) {
      this.debug.error(`[ISOLINUX] Failed to modify isolinux config ${isolinuxCfgPath}: ${error}`)
    }
  }

  /**
   * Extracts xorriso parameters from the original ISO using report_el_torito.
   * This ensures the rebuilt ISO has correct boot parameters matching the original.
   *
   * @param {string} isoPath - Path to the original ISO
   * @returns {Promise<string[]>} - Array of xorriso command arguments
   */
  private async getXorrisoParamsFromISO (isoPath: string): Promise<string[]> {
    try {
      this.debug.debug(`[XORRISO] Extracting boot parameters from: ${isoPath}`)

      // Run xorriso to get the mkisofs-compatible parameters
      const output = await this.executeCommand([
        'xorriso', '-indev', isoPath, '-report_el_torito', 'as_mkisofs'
      ])

      this.debug.debug(`[XORRISO] Raw report_el_torito output:\n${output}`)

      // Parse the output to extract useful parameters
      // The output contains mkisofs-style arguments that we can use
      const lines = output.split('\n').filter(line => line.trim())

      // Build the command from the report
      const params: string[] = []

      for (const line of lines) {
        // Skip comment lines
        if (line.trim().startsWith('#')) continue

        // Each line is a mkisofs-compatible argument
        // Parse it respecting quoted strings (e.g., Volume ID with spaces)
        const trimmedLine = line.trim()
        if (trimmedLine) {
          // Use shell-style argument parsing to handle quotes properly
          const parts = this.parseShellArgs(trimmedLine)
          params.push(...parts)
        }
      }

      this.debug.debug(`[XORRISO] Extracted ${params.length} parameters: ${params.join(' ')}`)
      return params
    } catch (error) {
      this.debug.error(`[XORRISO] Failed to extract parameters from ISO: ${error}`)
      // Return empty array, caller will use default parameters
      return []
    }
  }

  /**
   * Parses a shell-style argument string respecting single and double quotes.
   * For example: "-V 'Fedora 41 x86_64'" becomes ["-V", "Fedora 41 x86_64"]
   *
   * @param {string} line - The line to parse
   * @returns {string[]} - Array of parsed arguments
   */
  private parseShellArgs (line: string): string[] {
    const args: string[] = []
    let current = ''
    let inSingleQuote = false
    let inDoubleQuote = false

    for (let i = 0; i < line.length; i++) {
      const char = line[i]

      if (char === "'" && !inDoubleQuote) {
        inSingleQuote = !inSingleQuote
        // Don't include the quote character in the argument
      } else if (char === '"' && !inSingleQuote) {
        inDoubleQuote = !inDoubleQuote
        // Don't include the quote character in the argument
      } else if (char === ' ' && !inSingleQuote && !inDoubleQuote) {
        // Space outside quotes - end current argument
        if (current.length > 0) {
          args.push(current)
          current = ''
        }
      } else {
        current += char
      }
    }

    // Don't forget the last argument
    if (current.length > 0) {
      args.push(current)
    }

    return args
  }

  /**
   * Builds a tiny (~14 MB, <0.4s) UEFI-bootable secondary Kickstart seed ISO labeled
   * `OEMDRV` (`cdrom0`) containing Fedora's extracted `grubx64.efi`, a 6-line GRUB
   * chainloader (`search --file /images/pxeboot/vmlinuz` -> `inst.ks=hd:LABEL=OEMDRV:/ks.cfg`),
   * and `/ks.cfg` — leaving the multi-GB `fedora.iso` untouched and mounted read-only
   * as `cdrom1`. Falls back to legacy full ISO repack if `grubx64.efi` cannot be extracted.
   */
  public override async generateNewImage (): Promise<string> {
    if (!this.isoPath) {
      throw new Error('No ISO path specified')
    }
    if (process.env.INFINIBAY_DISABLE_SECONDARY_SEED_ISO === '1') {
      this.secondarySeedMode = false
      return super.generateNewImage()
    }

    const cacheDir = this.resolveBootCacheDir(this.isoPath)
    const grubEfiPath = path.join(cacheDir, 'grubx64.efi')
    const extractedGrub =
      await this.extractIsoSingleFile(this.isoPath, '/EFI/BOOT/grubx64.efi', grubEfiPath) ||
      await this.extractIsoSingleFile(this.isoPath, '/EFI/boot/grubx64.efi', grubEfiPath)

    if (!extractedGrub) {
      this.debug.warn('[FEDORA-SEED] Could not extract grubx64.efi from base ISO; falling back to legacy full repack')
      this.secondarySeedMode = false
      return super.generateNewImage()
    }

    // Read Volume ID from untouched Fedora ISO without extracting it
    let volumeId: string | undefined
    try {
      const volIdOutput = await this.executeCommand(['isoinfo', '-d', '-i', this.isoPath]) as string
      const match = volIdOutput.match(/^Volume id:\s*(.*)$/m)
      if (match && match[1]?.trim()) {
        volumeId = match[1].trim()
      }
    } catch {
      // fall back to cdrom stage2
    }

    this.secondarySeedMode = true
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

      stageDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'infinibay_fedora_seed_'))

      // 1. Write ks.cfg to root of OEMDRV seed ISO (auto-discovered natively by Anaconda)
      await fs.promises.writeFile(path.join(stageDir, 'ks.cfg'), configContent, 'utf8')

      // 2. Minimal GRUB2 config locating untouched fedora.iso (cdrom1) via /images/pxeboot/vmlinuz
      const stage2Arg = volumeId ? `inst.stage2=hd:LABEL=${volumeId}` : 'inst.stage2=cdrom'
      const grubCfg = [
        '# Infinibay secondary seed GRUB chainloader (zero base-ISO repack)',
        'set timeout=0',
        'set default=0',
        'menuentry "Automatic Install Fedora" {',
        '  search --no-floppy --file --set=iso_root /images/pxeboot/vmlinuz',
        `  linux ($iso_root)/images/pxeboot/vmlinuz ${stage2Arg} inst.ks=hd:LABEL=OEMDRV:/ks.cfg quiet`,
        '  initrd ($iso_root)/images/pxeboot/initrd.img',
        '}',
        ''
      ].join('\n')

      await fs.promises.mkdir(path.join(stageDir, 'EFI', 'BOOT'), { recursive: true })
      await fs.promises.writeFile(path.join(stageDir, 'EFI', 'BOOT', 'grub.cfg'), grubCfg, 'utf8')
      await fs.promises.writeFile(path.join(stageDir, 'EFI', 'BOOT', 'BOOT.conf'), grubCfg, 'utf8')

      // 3. Build FAT16 UEFI System Partition carrying Fedora's grubx64.efi + EFI/BOOT/grub.cfg
      const grubEfiBuf = await fs.promises.readFile(grubEfiPath)
      const grubCfgBuf = Buffer.from(grubCfg, 'utf8')
      const efiImg = buildFat16EfiImage(
        [
          { path: 'EFI/BOOT/BOOTX64.EFI', data: grubEfiBuf },
          { path: 'EFI/BOOT/grub.cfg', data: grubCfgBuf }
        ],
        'OEMDRV'
      )
      await fs.promises.writeFile(path.join(stageDir, 'efiboot.img'), efiImg)

      // 4. Build tiny UEFI-bootable OEMDRV seed ISO in <0.4s
      await this.executeCommand([
        'xorriso', '-as', 'mkisofs',
        '-J', '-R', '-l',
        '-V', 'OEMDRV',
        '-e', 'efiboot.img',
        '-no-emul-boot',
        '-o', newIsoPath,
        stageDir
      ])

      await this.cleanup(stageDir)
      this.debug.info(`[FEDORA-SEED] Generated secondary OEMDRV seed ISO: ${newIsoPath} (zero base-ISO repack)`)
      return newIsoPath
    } catch (err) {
      if (stageDir) await this.cleanup(stageDir)
      throw err
    }
  }

  /**
   * Creates a new ISO image with the Kickstart configuration.
   *
   * @param {string} newIsoPath - The path to the new ISO image file
   * @param {string} extractDir - The directory containing the extracted ISO
   * @returns {Promise<void>}
   */
  async createISO (newIsoPath: string, extractDir: string): Promise<void> {
    // Ensure the extractDir exists and has content
    if (!fs.existsSync(extractDir)) {
      throw new Error(`Extraction directory does not exist: ${extractDir}`)
    }

    this.debug.debug('[ISO] Creating Kickstart configuration file...')

    // Generate the configuration
    const config = await this.generateConfig()

    // Write ks.cfg to the root of the extracted directory
    const kickstartPath = path.join(extractDir, 'ks.cfg')
    await fs.promises.writeFile(kickstartPath, config)
    this.debug.debug(`[KICKSTART] Configuration written to ${kickstartPath}`)

    // Verify kickstart file was written
    const kickstartStats = await fs.promises.stat(kickstartPath)
    this.debug.debug(`[KICKSTART] File size: ${kickstartStats.size} bytes`)

    // Log first few lines for debugging
    const kickstartPreview = config.split('\n').slice(0, 10).join('\n')
    this.debug.debug(`[KICKSTART] Preview:\n${kickstartPreview}`)

    // Extract the original Volume ID from the source ISO BEFORE modifying GRUB configs
    // so both ISO9660 grub.cfg and the appended FAT EFI partition chainload stub use
    // the exact Volume ID (`hd:LABEL=<volumeId>`).
    let volumeId: string | undefined
    try {
      this.debug.debug(`[ISO] Extracting Volume ID using isoinfo from: ${this.isoPath}`)
      const volIdOutput = await this.executeCommand(['isoinfo', '-d', '-i', this.isoPath as string]) as string
      const match = volIdOutput.match(/^Volume id:\s*(.*)$/m)
      if (match && match[1]?.trim()) {
        volumeId = match[1].trim()
        this.debug.debug(`[ISO] Extracted original volume ID: ${volumeId}`)
      } else {
        this.debug.debug('warning', '[ISO] Could not parse volume ID from isoinfo output; falling back to cdrom boot args')
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error)
      this.debug.debug('warning', `[ISO] Failed to extract volume ID from ${this.isoPath}: ${errorMsg}`)
    }

    // Find and modify GRUB configurations
    // Common paths for GRUB config in Fedora/RHEL ISOs
    const potentialGrubPaths = [
      path.join(extractDir, 'boot/grub2/grub.cfg'), // BIOS GRUB2
      path.join(extractDir, 'EFI/BOOT/grub.cfg'),   // UEFI GRUB2
      path.join(extractDir, 'EFI/BOOT/BOOT.conf')   // UEFI Mac/fallback GRUB2
    ]

    let grubModified = false
    for (const grubPath of potentialGrubPaths) {
      if (fs.existsSync(grubPath)) {
        this.debug.debug(`[GRUB] Modifying GRUB configuration at ${grubPath}`)
        await this.modifyGrubConfigForKickstart(grubPath, volumeId)
        grubModified = true
      }
    }

    if (!grubModified) {
      this.debug.debug('warning', '[GRUB] Could not find any GRUB configuration files at expected paths to modify for Kickstart.')
    }

    // Find and modify isolinux configuration for BIOS boot
    const potentialIsolinuxPaths = [
      path.join(extractDir, 'isolinux/isolinux.cfg'),
      path.join(extractDir, 'syslinux/isolinux.cfg')
    ]

    let isolinuxModified = false
    for (const isolinuxPath of potentialIsolinuxPaths) {
      if (fs.existsSync(isolinuxPath)) {
        this.debug.debug(`[ISOLINUX] Modifying isolinux configuration at ${isolinuxPath}`)
        await this.modifyIsolinuxConfigForKickstart(isolinuxPath, volumeId)
        isolinuxModified = true
      }
    }

    if (!isolinuxModified) {
      this.debug.debug('warning', '[ISOLINUX] Could not find isolinux.cfg (BIOS boot may not work)')
    }

    this.debug.debug('[ISO] Checking necessary files for ISO recreation...')
    // Paths derived from xorriso report for Fedora
    const biosBootImg = path.join(extractDir, 'images/eltorito.img')
    const efiBootPath = path.join(extractDir, 'EFI/BOOT')

    if (!fs.existsSync(biosBootImg)) {
      this.debug.debug('warning', `[ISO] BIOS boot image not found at: ${biosBootImg}`)
    }
    if (!fs.existsSync(efiBootPath)) {
      this.debug.debug('warning', `[ISO] EFI boot directory not found at: ${efiBootPath}`)
    }

    // Get dynamic xorriso parameters from the original ISO
    const rawDynamicParams = await this.getXorrisoParamsFromISO(this.isoPath as string)
    const hasBootAnchors = rawDynamicParams.length > 0 &&
      (rawDynamicParams.includes('-b') || rawDynamicParams.includes('-e')) &&
      rawDynamicParams.includes('-append_partition')

    if (!hasBootAnchors) {
      throw new Error(
        `Failed to extract El Torito boot parameters from base ISO '${this.isoPath}' ` +
        '(xorriso -report_el_torito produced no usable -b/-e/-append_partition anchors). ' +
        'Refusing to fabricate boot geometry, which would silently produce a non-bootable ISO.'
      )
    }

    // Patch the appended FAT EFI System Partition image so UEFI OVMF boots our modified
    // ISO9660 `/EFI/BOOT/grub.cfg` (with inst.ks=...) instead of the unmodified grub.cfg
    // embedded inside the original ISO's appended EFI partition.
    let patchedEfiPath: string | null = null
    let dynamicParams = rawDynamicParams
    if (volumeId) {
      const patched = await this.patchAppendedEfiPartition(rawDynamicParams, `${extractDir}.efi.img`, volumeId)
      dynamicParams = patched.params
      patchedEfiPath = patched.efiImagePath
    }

    this.debug.debug('[XORRISO] Using dynamic parameters extracted from original ISO')
    const isoCreationCommandParts: string[] = [
      'xorriso',
      '-as', 'mkisofs',
      ...dynamicParams,
      '-o', newIsoPath,
      extractDir
    ]

    // Execute the command
    try {
      this.debug.debug(`[XORRISO] Creating Kickstart ISO with command:\n${isoCreationCommandParts.join(' ')}`)
      await this.executeCommand(isoCreationCommandParts)
      this.debug.debug(`[ISO] Successfully created Kickstart ISO at ${newIsoPath}`)

      // Diagnose the generated ISO for debugging
      await this.diagnoseGeneratedISO(newIsoPath)

      // Clean up the extracted directory
      this.debug.debug(`[ISO] Removing temporary directory: ${extractDir}`)
      await this.executeCommand(['rm', '-rf', extractDir])
      this.debug.debug(`[ISO] Removed temporary directory ${extractDir}`)
    } catch (error) {
      this.debug.error(`[ISO] Failed to create Kickstart ISO: ${error}`)
      // Attempt cleanup even on failure
      try {
        if (fs.existsSync(extractDir)) {
          this.debug.debug(`[ISO] Attempting cleanup of failed build directory: ${extractDir}`)
          await this.executeCommand(['rm', '-rf', extractDir])
        }
      } catch (cleanupError) {
        this.debug.error(`[ISO] Failed to cleanup temporary directory ${extractDir} after error: ${cleanupError}`)
      }
      throw error
    } finally {
      if (patchedEfiPath) {
        await fs.promises.rm(patchedEfiPath, { force: true }).catch(() => {})
      }
    }
  }

  /**
   * Extracts the appended FAT EFI System Partition referenced by xorriso's
   * `-append_partition 2 <type> --interval:local_fs:<start>-<end>::<isoPath>`,
   * patches `EFI/BOOT/grub.cfg` and `EFI/BOOT/BOOT.conf` inside the FAT image
   * to chainload our modified ISO9660 `/EFI/BOOT/grub.cfg`, and rewrites the
   * xorriso argument to point at the patched FAT image file.
   */
  private async patchAppendedEfiPartition (
    params: string[],
    efiOutputPath: string,
    volumeId: string
  ): Promise<{ params: string[]; efiImagePath: string | null }> {
    const outParams = params.slice()
    const idx = outParams.indexOf('-append_partition')
    if (idx === -1 || idx + 3 >= outParams.length) {
      return { params: outParams, efiImagePath: null }
    }

    const intervalArg = outParams[idx + 3]
    // Matches: --interval:local_fs:2457716d-2484259d::/opt/infinibay/iso/fedora.iso
    const m = intervalArg.match(/^--interval:local_fs:(\d+)([ds])-(\d+)([ds]):[^:]*:(.+)$/)
    if (!m) {
      this.debug.warn(`[EFI] Unrecognized -append_partition interval format: ${intervalArg}`)
      return { params: outParams, efiImagePath: null }
    }

    const unitBytes = (u: string): number => (u === 's' ? 2048 : 512)
    const startOffset = Number(m[1]) * unitBytes(m[2])
    const endInclusive = Number(m[3]) * unitBytes(m[4]) + unitBytes(m[4])
    const length = endInclusive - startOffset
    const sourceIso = m[5]

    if (!Number.isFinite(startOffset) || length <= 0 || length > 128 * 1024 * 1024) {
      this.debug.warn(`[EFI] Implausible appended EFI partition bounds (start=${startOffset}, len=${length})`)
      return { params: outParams, efiImagePath: null }
    }

    const fh = await fs.promises.open(sourceIso, 'r')
    const buf = Buffer.alloc(length)
    try {
      const { bytesRead } = await fh.read(buf, 0, length, startOffset)
      if (bytesRead !== length) {
        throw new Error(`Short read extracting EFI partition (${bytesRead}/${length} bytes)`)
      }
    } finally {
      await fh.close()
    }

    const safeLabel = volumeId.replace(/'/g, "'\\''")
    const stubText =
      `search --no-floppy --set=root -l '${safeLabel}'\n` +
      'configfile /EFI/BOOT/grub.cfg\n'

    const patchedCount = this.patchFatFilesInPlace(
      buf,
      ['EFI/BOOT/grub.cfg', 'EFI/BOOT/BOOT.conf'],
      Buffer.from(stubText, 'utf8')
    )

    if (patchedCount === 0) {
      this.debug.warn('[EFI] No EFI/BOOT/grub.cfg or BOOT.conf entries found inside appended FAT partition; leaving original partition intact')
      return { params: outParams, efiImagePath: null }
    }

    await fs.promises.writeFile(efiOutputPath, buf)
    outParams[idx + 3] = efiOutputPath
    this.debug.info(`[EFI] Patched ${patchedCount} GRUB config file(s) inside appended FAT EFI partition (${efiOutputPath})`)
    return { params: outParams, efiImagePath: efiOutputPath }
  }

  /**
   * Minimal pure-TS FAT12/FAT16/FAT32 in-place file patcher. Replaces existing file
   * contents at their first cluster with `replacement` (which must fit in 1 cluster)
   * without altering the FAT allocation table.
   */
  private patchFatFilesInPlace (fat: Buffer, targetPaths: string[], replacement: Buffer): number {
    if (fat.length < 512) return 0
    const bytesPerSector = fat.readUInt16LE(11)
    const sectorsPerCluster = fat.readUInt8(13)
    const reservedSectors = fat.readUInt16LE(14)
    const numFats = fat.readUInt8(16)
    const rootEntryCount = fat.readUInt16LE(17)
    const fatSize16 = fat.readUInt16LE(22)
    const fatSize32 = fat.readUInt32LE(36)
    const fatSize = fatSize16 !== 0 ? fatSize16 : fatSize32
    if (bytesPerSector < 512 || sectorsPerCluster === 0 || numFats === 0 || fatSize === 0) {
      return 0
    }

    const clusterSize = bytesPerSector * sectorsPerCluster
    if (replacement.length > clusterSize) {
      throw new Error(`FAT replacement payload (${replacement.length}B) exceeds cluster size (${clusterSize}B)`)
    }

    const rootDirSectors = Math.ceil((rootEntryCount * 32) / bytesPerSector)
    const rootDirOffset = (reservedSectors + numFats * fatSize) * bytesPerSector
    const firstDataSector = reservedSectors + numFats * fatSize + rootDirSectors
    const clusterToOffset = (cluster: number): number =>
      (firstDataSector + (cluster - 2) * sectorsPerCluster) * bytesPerSector

    const readDirEntries = (dirOffset: number, byteLen: number): Array<{
      name: string
      shortName: string
      isDir: boolean
      cluster: number
      fileSize: number
      entryOffset: number
    }> => {
      const results: Array<{
        name: string
        shortName: string
        isDir: boolean
        cluster: number
        fileSize: number
        entryOffset: number
      }> = []
      let lfnParts: string[] = []
      for (let off = dirOffset; off + 32 <= dirOffset + byteLen && off + 32 <= fat.length; off += 32) {
        const firstByte = fat[off]
        if (firstByte === 0x00) break
        if (firstByte === 0xe5) {
          lfnParts = []
          continue
        }
        const attr = fat[off + 11]
        if (attr === 0x0f) {
          // Long File Name (VFAT) entry — collect UTF-16LE characters
          const chars: number[] = []
          for (const [s, e] of [[1, 11], [14, 26], [28, 32]]) {
            for (let p = s; p < e; p += 2) {
              const code = fat.readUInt16LE(off + p)
              if (code === 0x0000 || code === 0xffff) break
              chars.push(code)
            }
          }
          lfnParts.unshift(String.fromCharCode(...chars))
          continue
        }
        if (attr & 0x08) {
          // Volume label
          lfnParts = []
          continue
        }
        const base = fat.subarray(off, off + 8).toString('ascii').trimEnd()
        const ext = fat.subarray(off + 8, off + 11).toString('ascii').trimEnd()
        const shortName = ext ? `${base}.${ext}` : base
        const longName = lfnParts.join('')
        lfnParts = []
        const clusterHigh = rootEntryCount === 0 ? fat.readUInt16LE(off + 20) : 0
        const clusterLow = fat.readUInt16LE(off + 26)
        const cluster = (clusterHigh << 16) | clusterLow
        const fileSize = fat.readUInt32LE(off + 28)
        results.push({
          name: longName || shortName,
          shortName,
          isDir: Boolean(attr & 0x10),
          cluster,
          fileSize,
          entryOffset: off
        })
      }
      return results
    }

    let patched = 0
    for (const relPath of targetPaths) {
      const segments = relPath.split('/').filter(Boolean)
      let dirOffset = rootEntryCount > 0 ? rootDirOffset : clusterToOffset(fat.readUInt32LE(44))
      let dirLen = rootEntryCount > 0 ? rootEntryCount * 32 : clusterSize
      let targetEntry: ReturnType<typeof readDirEntries>[number] | undefined

      for (let i = 0; i < segments.length; i++) {
        const segLower = segments[i].toLowerCase()
        const entries = readDirEntries(dirOffset, dirLen)
        const found = entries.find(
          (e) => e.name.toLowerCase() === segLower || e.shortName.toLowerCase() === segLower
        )
        if (!found) {
          targetEntry = undefined
          break
        }
        if (i === segments.length - 1) {
          targetEntry = found
        } else if (found.isDir && found.cluster >= 2) {
          dirOffset = clusterToOffset(found.cluster)
          dirLen = clusterSize
        } else {
          targetEntry = undefined
          break
        }
      }

      if (!targetEntry || targetEntry.isDir || targetEntry.cluster < 2) continue
      const dataOff = clusterToOffset(targetEntry.cluster)
      if (dataOff + clusterSize > fat.length) continue

      if (replacement.length <= targetEntry.fileSize && targetEntry.fileSize <= clusterSize) {
        // Keep exact original file size by padding with trailing newlines/spaces (leaves FAT metadata untouched)
        replacement.copy(fat, dataOff)
        fat.fill(0x20, dataOff + replacement.length, dataOff + targetEntry.fileSize)
        if (targetEntry.fileSize > replacement.length) {
          fat[dataOff + targetEntry.fileSize - 1] = 0x0a
        }
      } else {
        replacement.copy(fat, dataOff)
        fat.fill(0x00, dataOff + replacement.length, dataOff + clusterSize)
        fat.writeUInt32LE(replacement.length, targetEntry.entryOffset + 28)
      }
      patched++
    }
    return patched
  }

  /**
   * Diagnoses the generated ISO for debugging purposes.
   * Verifies the ISO structure and boot configuration.
   *
   * @param {string} isoPath - Path to the generated ISO
   */
  private async diagnoseGeneratedISO (isoPath: string): Promise<void> {
    try {
      this.debug.debug(`[DIAGNOSE] Analyzing generated ISO: ${isoPath}`)

      // Check ISO exists and get size
      const stats = await fs.promises.stat(isoPath)
      this.debug.debug(`[DIAGNOSE] ISO size: ${(stats.size / (1024 * 1024)).toFixed(2)} MB`)

      // List root files to verify ks.cfg is present
      try {
        const listOutput = await this.executeCommand(['isoinfo', '-l', '-i', isoPath])
        const hasKickstart = listOutput.includes('ks.cfg') || listOutput.includes('KS.CFG')
        this.debug.debug(`[DIAGNOSE] ks.cfg present in ISO root: ${hasKickstart}`)

        if (!hasKickstart) {
          this.debug.debug('warning', '[DIAGNOSE] WARNING: ks.cfg not found in ISO root! Kickstart may fail.')
        }
      } catch (listError) {
        this.debug.debug('warning', `[DIAGNOSE] Could not list ISO contents: ${listError}`)
      }

      // Get ISO info for Volume ID and boot flags
      try {
        const infoOutput = await this.executeCommand(['isoinfo', '-d', '-i', isoPath])
        this.debug.debug(`[DIAGNOSE] ISO info:\n${infoOutput}`)

        // Extract Volume ID for verification
        const volIdMatch = infoOutput.match(/^Volume id:\s*(.*)$/m)
        if (volIdMatch && volIdMatch[1]) {
          this.debug.debug(`[DIAGNOSE] Generated ISO Volume ID: ${volIdMatch[1].trim()}`)
        }

        // Check for bootable flag
        const isBootable = infoOutput.includes('Bootable') || infoOutput.includes('El Torito')
        this.debug.debug(`[DIAGNOSE] ISO appears bootable: ${isBootable}`)
      } catch (infoError) {
        this.debug.debug('warning', `[DIAGNOSE] Could not get ISO info: ${infoError}`)
      }
    } catch (error) {
      this.debug.debug('warning', `[DIAGNOSE] ISO diagnosis failed: ${error}`)
      // Don't throw - diagnosis is optional and shouldn't block ISO creation
    }
  }

  /**
   * Validates the Kickstart configuration.
   * Checks for required directives and basic syntax.
   * @param {string} configContent - The Kickstart configuration content
   * @returns {Promise<{ valid: boolean; errors: string[] }>} Validation result
   */
  protected async validateConfig (configContent: string): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = []

    try {
      const lines = configContent.split('\n')

      // Check for required directives
      const requiredDirectives = [
        { pattern: /^lang\s+/, name: 'lang (language)' },
        { pattern: /^keyboard\s+/, name: 'keyboard' },
        { pattern: /^timezone\s+/, name: 'timezone' },
        { pattern: /^(rootpw|user)\s+/, name: 'rootpw or user' },
        { pattern: /^(autopart|part|clearpart)/, name: 'partitioning (autopart/part/clearpart)' }
      ]

      for (const directive of requiredDirectives) {
        const found = lines.some(line => directive.pattern.test(line.trim()))
        if (!found) {
          errors.push(`Missing required Kickstart directive: ${directive.name}`)
        }
      }

      // Check for %packages section. The header may carry options
      // (e.g. `%packages --ignoremissing`), so match the directive rather than
      // requiring a bare line — the same way the section start/end check below does.
      const hasPackages = lines.some(line => /^%packages(\s|$)/.test(line.trim()))
      if (!hasPackages) {
        errors.push('Missing required %packages section')
      }

      // Check for matching %end tags
      const sectionStarts = lines.filter(line => /^%(packages|pre|post|addon)/.test(line.trim())).length
      const sectionEnds = lines.filter(line => line.trim() === '%end').length
      if (sectionStarts !== sectionEnds) {
        errors.push('Mismatched section start/end tags (check %end directives)')
      }

      if (errors.length > 0) {
        return { valid: false, errors }
      }

      this.debug.debug('Kickstart configuration validation passed')
      return { valid: true, errors: [] }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error)
      errors.push(`Validation error: ${errorMsg}`)
      return { valid: false, errors }
    }
  }
}

// Back-compat alias: this installer was formerly distro-named.
export { KickstartInstaller as UnattendedRedHatManager }
