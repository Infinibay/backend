import express, { Express } from 'express'
import isoUploadRouter from '../routes/isoUpload'
import agentRouter from '../routes/agent'
import scriptsRouter from '../routes/scripts'
import wallpapersRouter from '../routes/wallpapers'
import clusterRouter from '../routes/cluster'
import machinesRouter, { screenshotsRouter } from '../routes/machines'
import auditExportRouter from '../routes/auditExport'
import diagnosticsRouter from '../routes/diagnostics'

export const configureRoutes = (app: Express): void => {
  // Add health check endpoint
  app.get('/health', (req, res) => {
    res.status(200).send('OK')
  })

  // Mount the ISO upload router
  app.use('/isoUpload', isoUploadRouter)

  // Mount the Infinibay Agent router for serving binaries and scripts
  // Keep /api/infiniservice and /infiniservice aliases for backward compatibility with older VMs
  app.use('/api/agent', agentRouter)
  app.use('/api/infiniservice', agentRouter)
  app.use('/infiniservice', agentRouter)

  // Serve staged Helios Windows & Linux guest bundles for live guest updates & provisioning
  app.use('/helios/guest-win', express.static('/opt/infinibay/helios-guest-win'))
  app.use('/helios/guest-linux', express.static('/opt/infinibay/helios-guest-win/linux'))

  // Mount the scripts router for serving script content during first boot
  app.use('/scripts', scriptsRouter)

  // Mount the wallpapers API router - serves wallpapers from configured directory
  app.use('/api/wallpapers', wallpapersRouter)

  // Mount the cluster router — node-agent heartbeat/registration (multi-node)
  app.use('/cluster', clusterRouter)

  // Mount the machines API router — downloadable InfiniGPU connection files & preview aliases
  app.use('/api/machines', machinesRouter)

  // Mount the clean virtual VM screenshot endpoint (`/screenshots/:id`)
  app.use('/screenshots', screenshotsRouter)

  // Mount the audit export API router — streaming CSV/NDJSON exports
  app.use('/api/audit/export', auditExportRouter)

  // Mount the VM Debug Mode & Zero-PII Diagnostic Bundle router
  app.use('/api/diagnostics', diagnosticsRouter)
}
