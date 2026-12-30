import {
  CANONICAL_LAYER_ORDER,
  LAYER_METADATA,
  type CanaryGateReport,
  type DiagnosticBundleSubject,
  type DiagnosticCheckResult,
  type DiagnosticStatus,
  type EvidenceMap,
  type LayerReport,
  type RootCauseFinding
} from './types'

export interface SummaryRenderInput {
  bundleId: string
  generatedDateUtc: string
  overallStatus: DiagnosticStatus
  counts: {
    total: number
    pass: number
    warn: number
    fail: number
    skip: number
  }
  subject: DiagnosticBundleSubject
  rootCauses: RootCauseFinding[]
  standaloneFindings: DiagnosticCheckResult[]
  layers: LayerReport[]
  canaryGate: CanaryGateReport
}

function formatEvidenceInline (evidence: EvidenceMap): string {
  const entries = Object.entries(evidence)
  if (entries.length === 0) return '_no additional evidence_'
  return entries
    .slice(0, 10)
    .map(([k, v]) => `\`${k}=${typeof v === 'string' ? JSON.stringify(v) : String(v)}\``)
    .join(', ')
}

function severityLabel (severity: string, status?: DiagnosticStatus): string {
  if (severity === 'critical' || status === 'fail') return 'CRITICAL'
  if (severity === 'warning' || status === 'warn') return 'WARNING'
  return 'INFO'
}

function statusBadge (status: DiagnosticStatus): string {
  return status.toUpperCase()
}

/**
 * Renders the executive Zero-PII `summary.md` report in crisp English technical
 * markdown matching Section 9.2 of the canonical specification.
 */
export class SummaryRenderer {
  public render (input: SummaryRenderInput): string {
    const lines: string[] = []
    const {
      bundleId,
      generatedDateUtc,
      overallStatus,
      counts,
      subject,
      rootCauses,
      standaloneFindings,
      layers,
      canaryGate
    } = input

    lines.push(`# Infinibay — Zero-PII Diagnostic Report (\`${subject.vmPseudo}\` @ \`${subject.nodePseudo}\`)`)
    lines.push('')

    const headerBadge =
      overallStatus === 'fail'
        ? `FAIL — ${counts.fail} CRITICAL · ${counts.warn} WARNINGS · ${counts.pass} OK`
        : overallStatus === 'warn'
          ? `WARN — 0 CRITICAL · ${counts.warn} WARNINGS · ${counts.pass} OK`
          : `PASS — 0 CRITICAL · 0 WARNINGS · ${counts.pass} OK`

    lines.push(
      `> **OVERALL STATUS: ${headerBadge}** ` +
      `*(${counts.total} checks evaluated · ${counts.skip} skipped · ${rootCauses.length} correlated root causes · ` +
      `UTC Date: \`${generatedDateUtc}\` · Bundle: \`${bundleId}\` · Canary Gate: \`${canaryGate.hitsCount} hits\`)*`
    )
    lines.push('')

    const debugStr = subject.debugModeActive
      ? `ON (${subject.debugModeRemainingSec} s remaining)`
      : 'OFF'

    lines.push(
      `**Technical Profile (Anonymized):** OS \`${subject.os}\` · Status \`${subject.status}\` · ` +
      `Hypervisor \`${subject.hypervisor}\` · \`${subject.vcpuCount} vCPU / ${subject.ramGb} GiB RAM\` · ` +
      `GPU \`${subject.gpuMode}\` · Protocol \`${subject.graphicProtocol}\` · Debug Mode: \`${debugStr}\``
    )
    lines.push('')
    lines.push('---')
    lines.push('')

    // Top section: Issues Found (Ordered by Root Cause)
    lines.push('## Issues Found (Ordered by Root Cause)')
    lines.push('')

    let issueIndex = 0
    if (rootCauses.length === 0 && standaloneFindings.length === 0) {
      lines.push('No issues detected across all 6 layers.')
      lines.push('')
    } else {
      for (const rc of rootCauses) {
        issueIndex++
        const sev = severityLabel(rc.severity)
        lines.push(`### ${issueIndex}. [${sev}] ${rc.title} (\`${rc.id}\`)`)
        lines.push(`- **Summary:** ${rc.summary}`)
        const layerList = rc.affectedLayers.map(l => `\`${l}\``).join(', ')
        const checkList = rc.checkIds.map(id => `\`${id}\``).join(', ')
        const suppressedNote = rc.suppressedCascadeIds.length > 0
          ? ` *(suppressed cascades: ${rc.suppressedCascadeIds.map(id => `\`${id}\``).join(', ')})*`
          : ''
        lines.push(`- **Affected layers:** ${layerList} (${checkList})${suppressedNote}`)
        lines.push(`- **Technical evidence (Zero-PII):** ${formatEvidenceInline(rc.evidence)}`)
        lines.push(`- **Recommended action:** ${rc.recommendedAction}`)
        lines.push('')
      }

      for (const check of standaloneFindings) {
        issueIndex++
        const sev = severityLabel(check.severity, check.status)
        lines.push(`### ${issueIndex}. [${sev}] ${check.title} (\`${check.id}\`)`)
        lines.push(`- **Summary:** ${check.summary}`)
        lines.push(`- **Affected layers:** \`${check.layer}\` (\`${check.id}\`)`)
        lines.push(`- **Technical evidence (Zero-PII):** ${formatEvidenceInline(check.evidence)}`)
        if (check.recommendation) {
          lines.push(`- **Recommended action:** ${check.recommendation}`)
        }
        lines.push('')
      }
    }

    lines.push('---')
    lines.push('')

    // Middle section: Layer Summary (L1..L6)
    lines.push('## Layer Summary (L1..L6)')
    lines.push('')
    lines.push('| Layer | Domain | Total | OK | Warnings | Critical | Skipped | Status |')
    lines.push('|---|---|---:|---:|---:|---:|---:|---|')

    const layerMap = new Map(layers.map(l => [l.layer, l]))
    for (const lid of CANONICAL_LAYER_ORDER) {
      const report = layerMap.get(lid)
      const domain = LAYER_METADATA[lid].domain
      if (report) {
        lines.push(
          `| **${lid}** | ${domain} | ${report.counts.total} | ${report.counts.pass} | ` +
          `${report.counts.warn} | ${report.counts.fail} | ${report.counts.skip} | \`${statusBadge(report.status)}\` |`
        )
      } else {
        lines.push(`| **${lid}** | ${domain} | 0 | 0 | 0 | 0 | 0 | \`SKIP\` |`)
      }
    }

    lines.push(
      `| **Total** | **Full Diagnostic Suite** | **${counts.total}** | **${counts.pass}** | ` +
      `**${counts.warn}** | **${counts.fail}** | **${counts.skip}** | **\`${statusBadge(overallStatus)}\`** |`
    )
    lines.push('')
    lines.push('---')
    lines.push('')

    // Bottom section: Final Summary — Issues Found
    lines.push('## Final Summary — Issues Found')
    lines.push('')

    if (rootCauses.length === 0 && standaloneFindings.length === 0) {
      lines.push('- No issues detected across all 6 layers (`PASS`).')
    } else {
      lines.push('In summary, the issues found were:')
      let idx = 0
      for (const rc of rootCauses) {
        idx++
        const sev = severityLabel(rc.severity)
        const ids = rc.checkIds.map(id => `\`${id}\``).join(' + ')
        lines.push(`${idx}. **[${sev} — ${ids || `\`${rc.id}\``}]** ${rc.title} (\`${rc.id}\`).`)
      }
      for (const check of standaloneFindings) {
        idx++
        const sev = severityLabel(check.severity, check.status)
        lines.push(`${idx}. **[${sev} — \`${check.id}\`]** ${check.title}: ${check.summary}`)
      }
    }
    lines.push('')

    return lines.join('\n')
  }
}
