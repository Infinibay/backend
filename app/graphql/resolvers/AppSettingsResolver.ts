import { Resolver, Query, Mutation, Arg, Ctx } from 'type-graphql'
import { AppSettingsService, AppSettingsUpdateInput } from '@services/AppSettingsService'
import { AppSettings, AppSettingsInput } from '@graphql/types/AppSettingsType'
import { InfinibayContext } from '@utils/context'
import { Can } from '@main/permissions'
import { AUDIT_ACTIONS } from '@main/audit'

function toGraphql (s: {
  id: string
  theme: string
  wallpaper: string
  logoUrl: string | null
  interfaceSize: string
  brandName: string | null
  themePreset: string | null
  accentColor: string | null
  accent2Color: string | null
  accent3Color: string | null
  createdAt: Date
  updatedAt: Date
}): AppSettings {
  return {
    id: s.id,
    theme: s.theme,
    wallpaper: s.wallpaper,
    logoUrl: s.logoUrl,
    interfaceSize: s.interfaceSize,
    brandName: s.brandName,
    themePreset: s.themePreset,
    accentColor: s.accentColor,
    accent2Color: s.accent2Color,
    accent3Color: s.accent3Color,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt
  }
}

@Resolver()
export class AppSettingsResolver {
  /**
   * Get current app settings
   */
  @Query(() => AppSettings)
  @Can('appSettings:view')
  async getAppSettings (@Ctx() { prisma }: InfinibayContext): Promise<AppSettings> {
    const appSettingsService = new AppSettingsService(prisma)
    const settings = await appSettingsService.getAppSettings()
    return toGraphql(settings)
  }

  /**
   * Update app settings
   */
  @Mutation(() => AppSettings)
  @Can('appSettings:edit')
  async updateAppSettings (
    @Arg('input') input: AppSettingsInput,
    @Ctx() context: InfinibayContext
  ): Promise<AppSettings> {
    const { prisma } = context
    const appSettingsService = new AppSettingsService(prisma)

    // Build update object with only provided fields. Allow-list keeps
    // surprise/unsupported fields out of the Prisma call.
    const updateData: AppSettingsUpdateInput = {}
    if (input.theme !== undefined) updateData.theme = input.theme
    if (input.wallpaper !== undefined) updateData.wallpaper = input.wallpaper
    if (input.logoUrl !== undefined) updateData.logoUrl = input.logoUrl
    if (input.interfaceSize !== undefined) updateData.interfaceSize = input.interfaceSize
    if (input.brandName !== undefined) updateData.brandName = input.brandName
    if (input.themePreset !== undefined) updateData.themePreset = input.themePreset
    if (input.accentColor !== undefined) updateData.accentColor = input.accentColor
    if (input.accent2Color !== undefined) updateData.accent2Color = input.accent2Color
    if (input.accent3Color !== undefined) updateData.accent3Color = input.accent3Color

    const previousSettings = await appSettingsService.getAppSettings().catch(() => null)
    const updatedSettings = await appSettingsService.updateAppSettings(updateData)

    const pickFields = (s: typeof updatedSettings) => ({
      theme: s?.theme,
      wallpaper: s?.wallpaper,
      logoUrl: s?.logoUrl,
      interfaceSize: s?.interfaceSize,
      brandName: s?.brandName,
      themePreset: s?.themePreset,
      accentColor: s?.accentColor,
      accent2Color: s?.accent2Color,
      accent3Color: s?.accent3Color
    })
    await context.audit?.record({
      action: AUDIT_ACTIONS.SETTINGS_UPDATED,
      resourceType: 'app_settings',
      resourceId: updatedSettings.id,
      summary: 'Updated application settings',
      changes: previousSettings
        ? { before: pickFields(previousSettings), after: pickFields(updatedSettings) }
        : { after: updateData as Record<string, unknown> }
    }).catch(() => {})

    const rawInput = input as unknown as Record<string, unknown>
    const prevRaw = previousSettings as unknown as Record<string, unknown> | null
    if (
      (rawInput.auditRetentionDays !== undefined && rawInput.auditRetentionDays !== prevRaw?.auditRetentionDays) ||
      (rawInput.auditArchiveEnabled !== undefined && rawInput.auditArchiveEnabled !== prevRaw?.auditArchiveEnabled)
    ) {
      await context.audit?.record({
        action: AUDIT_ACTIONS.AUDIT_RETENTION_UPDATED,
        resourceType: 'audit',
        resourceId: updatedSettings.id,
        summary: 'Updated audit retention settings',
        changes: {
          before: {
            auditRetentionDays: prevRaw?.auditRetentionDays ?? null,
            auditArchiveEnabled: prevRaw?.auditArchiveEnabled ?? null
          },
          after: {
            auditRetentionDays: rawInput.auditRetentionDays ?? prevRaw?.auditRetentionDays ?? null,
            auditArchiveEnabled: rawInput.auditArchiveEnabled ?? prevRaw?.auditArchiveEnabled ?? null
          }
        }
      }).catch(() => {})
    }

    return toGraphql(updatedSettings)
  }
}
