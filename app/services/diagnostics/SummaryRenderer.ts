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
  if (entries.length === 0) return '_sin evidencia adicional_'
  return entries
    .slice(0, 10)
    .map(([k, v]) => `\`${k}=${typeof v === 'string' ? JSON.stringify(v) : String(v)}\``)
    .join(', ')
}

function severityLabelEs (severity: string, status?: DiagnosticStatus): string {
  if (severity === 'critical' || status === 'fail') return 'CRÍTICO'
  if (severity === 'warning' || status === 'warn') return 'ADVERTENCIA'
  return 'INFO'
}

function statusBadge (status: DiagnosticStatus): string {
  return status.toUpperCase()
}

/**
 * Renders the executive Zero-PII `summary.md` report in Spanish/technical markdown
 * matching Section 9.2 of the canonical specification.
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

    lines.push(`# Infinibay — Reporte de Diagnóstico Zero-PII (\`${subject.vmPseudo}\` @ \`${subject.nodePseudo}\`)`)
    lines.push('')

    const headerBadge =
      overallStatus === 'fail'
        ? `FAIL — ${counts.fail} CRÍTICOS · ${counts.warn} ADVERTENCIAS · ${counts.pass} OK`
        : overallStatus === 'warn'
          ? `WARN — 0 CRÍTICOS · ${counts.warn} ADVERTENCIAS · ${counts.pass} OK`
          : `PASS — 0 CRÍTICOS · 0 ADVERTENCIAS · ${counts.pass} OK`

    lines.push(
      `> **ESTADO GENERAL: ${headerBadge}** ` +
      `*(${counts.total} checks evaluados · ${counts.skip} omitidos · ${rootCauses.length} causas raíz correlacionadas · ` +
      `Fecha UTC: \`${generatedDateUtc}\` · Bundle: \`${bundleId}\` · Canary Gate: \`${canaryGate.hitsCount} hits\`)*`
    )
    lines.push('')

    const debugStr = subject.debugModeActive
      ? `ON (${subject.debugModeRemainingSec} s restantes)`
      : 'OFF'

    lines.push(
      `**Perfil Técnico (Anonimizado):** OS \`${subject.os}\` · Estado \`${subject.status}\` · ` +
      `Hypervisor \`${subject.hypervisor}\` · \`${subject.vcpuCount} vCPU / ${subject.ramGb} GiB RAM\` · ` +
      `GPU \`${subject.gpuMode}\` · Protocolo \`${subject.graphicProtocol}\` · Debug Mode: \`${debugStr}\``
    )
    lines.push('')
    lines.push('---')
    lines.push('')

    // Top section: Problemas Encontrados (Ordenados por Causa Raíz)
    lines.push('## Problemas Encontrados (Ordenados por Causa Raíz)')
    lines.push('')

    let issueIndex = 0
    if (rootCauses.length === 0 && standaloneFindings.length === 0) {
      lines.push('No se detectaron problemas críticos ni advertencias en las capas evaluadas (`L1..L6`).')
      lines.push('')
    } else {
      for (const rc of rootCauses) {
        issueIndex++
        const sev = severityLabelEs(rc.severity)
        lines.push(`### ${issueIndex}. [${sev}] ${rc.title} (\`${rc.id}\`)`)
        lines.push(`- **Resumen:** ${rc.summary}`)
        const layerList = rc.affectedLayers.map(l => `\`${l}\``).join(', ')
        const checkList = rc.checkIds.map(id => `\`${id}\``).join(', ')
        const suppressedNote = rc.suppressedCascadeIds.length > 0
          ? ` *(cascadas suprimidas: ${rc.suppressedCascadeIds.map(id => `\`${id}\``).join(', ')})*`
          : ''
        lines.push(`- **Capas afectadas:** ${layerList} (${checkList})${suppressedNote}`)
        lines.push(`- **Evidencia técnica (Zero-PII):** ${formatEvidenceInline(rc.evidence)}`)
        lines.push(`- **Acción recomendada:** ${rc.recommendedAction}`)
        lines.push('')
      }

      for (const check of standaloneFindings) {
        issueIndex++
        const sev = severityLabelEs(check.severity, check.status)
        lines.push(`### ${issueIndex}. [${sev}] ${check.title} (\`${check.id}\`)`)
        lines.push(`- **Resumen:** ${check.summary}`)
        lines.push(`- **Capas afectadas:** \`${check.layer}\` (\`${check.id}\`)`)
        lines.push(`- **Evidencia técnica (Zero-PII):** ${formatEvidenceInline(check.evidence)}`)
        if (check.recommendation) {
          lines.push(`- **Acción recomendada:** ${check.recommendation}`)
        }
        lines.push('')
      }
    }

    lines.push('---')
    lines.push('')

    // Middle section: Resumen por Capa (L1..L6)
    lines.push('## Resumen por Capa (L1..L6)')
    lines.push('')
    lines.push('| Capa | Dominio | Total | OK | Advertencias | Críticos | Omitidos | Estado |')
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
      `| **Total** | **Suite Diagnóstica Completa** | **${counts.total}** | **${counts.pass}** | ` +
      `**${counts.warn}** | **${counts.fail}** | **${counts.skip}** | **\`${statusBadge(overallStatus)}\`** |`
    )
    lines.push('')
    lines.push('---')
    lines.push('')

    // Bottom section: Resumen Final — Problemas Encontrados
    lines.push('## Resumen Final — Problemas Encontrados')
    lines.push('')

    if (rootCauses.length === 0 && standaloneFindings.length === 0) {
      lines.push('- Todos los checks ejecutados finalizaron sin incidentes (`PASS`).')
    } else {
      lines.push('En resumen, los problemas encontrados fueron:')
      let idx = 0
      for (const rc of rootCauses) {
        idx++
        const sev = severityLabelEs(rc.severity)
        const ids = rc.checkIds.map(id => `\`${id}\``).join(' + ')
        lines.push(`${idx}. **[${sev} — ${ids || `\`${rc.id}\``}]** ${rc.title} (\`${rc.id}\`).`)
      }
      for (const check of standaloneFindings) {
        idx++
        const sev = severityLabelEs(check.severity, check.status)
        lines.push(`${idx}. **[${sev} — \`${check.id}\`]** ${check.title}: ${check.summary}`)
      }
    }
    lines.push('')

    return lines.join('\n')
  }
}
