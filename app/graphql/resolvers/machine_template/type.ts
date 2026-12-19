import { ObjectType, Field, Int, Float, ID, InputType, registerEnumType } from 'type-graphql'
import { GraphQLJSONObject } from 'graphql-type-json'
import { OrderByDirection } from '@utils/pagination'

@ObjectType()
export class BlueprintGoldenImageSummary {
    @Field(() => ID)
      id: string = ''

    @Field(() => String)
      name: string = ''

    @Field(() => String)
      status: string = 'draft'

    @Field(() => Int)
      version: number = 1

    @Field(() => Float)
      sizeBytes: number = 0

    @Field(() => Date, { nullable: true })
      sealedAt?: Date | null
}

@ObjectType()
export class NodeDensityEstimate {
    @Field(() => ID)
      nodeId: string = ''

    @Field(() => String)
      nodeName: string = ''

    @Field(() => String)
      nodeStatus: string = 'online'

    @Field(() => Int)
      totalCores: number = 0

    @Field(() => Int)
      totalRamGb: number = 0

    @Field(() => Int)
      allocatedCores: number = 0

    @Field(() => Int)
      allocatedRamGb: number = 0

    @Field(() => Int)
      totalVramMb: number = 0

    @Field(() => Int)
      allocatedVramMb: number = 0

    @Field(() => Int)
      gpuCount: number = 0

    @Field(() => String)
      gpuSummary: string = ''

    @Field(() => Int)
      maxVmsFit: number = 0

    @Field(() => Int)
      cpuUsagePct: number = 0

    @Field(() => Int)
      ramUsagePct: number = 0

    @Field(() => Int)
      vramUsagePct: number = 0

    @Field(() => String)
      bottleneck: string = 'none'

    @Field(() => Int)
      estimatedBootSec: number = 540
}

@InputType()
export class BlueprintDensityInput {
    @Field(() => Int)
      cores: number = 4

    @Field(() => Int)
      ram: number = 8

    @Field(() => Int)
      storage: number = 50

    @Field(() => Boolean, { nullable: true, defaultValue: false })
      gpuEnabled?: boolean

    @Field(() => String, { nullable: true })
      gpuMode?: string | null

    @Field(() => Int, { nullable: true })
      gpuVramMinMb?: number | null

    @Field(() => ID, { nullable: true })
      goldenImageId?: string | null
}

@ObjectType()
export class MachineTemplateApplicationLink {
    @Field(() => ID)
      applicationId: string = ''

    @Field(() => String, { nullable: true })
      name?: string

    @Field(() => GraphQLJSONObject, { nullable: true })
      parameters?: Record<string, unknown>
}

@ObjectType()
export class MachineTemplateScriptLink {
    @Field(() => ID)
      scriptId: string = ''

    @Field(() => String, { nullable: true })
      name?: string

    @Field(() => Int)
      order: number = 0

    @Field(() => GraphQLJSONObject, { nullable: true })
      inputValues?: Record<string, unknown>
}

@ObjectType()
export class MachineTemplateType {
    @Field(() => ID)
      id: string = ''

    @Field(() => String, { nullable: true })
      name: string | null = null

    @Field(() => String, { nullable: true })
      description: string | null = null

    @Field(() => Int)
      cores: number = 0

    @Field(() => Int)
      ram: number = 0

    @Field(() => Int)
      storage: number = 0

    @Field(() => Date)
      createdAt: Date = new Date()

    @Field(() => ID, { nullable: true })
      categoryId: string | null = null

    @Field(() => Int, { nullable: true })
      totalMachines?: number

    @Field(() => String, { nullable: true })
      osType?: string | null

    @Field(() => String, { nullable: true })
      wallpaperUrl?: string | null

    @Field(() => String, { nullable: true })
      powerPlan?: string | null

    @Field(() => Boolean, { nullable: true })
      encryptDisk?: boolean

    @Field(() => ID, { nullable: true })
      goldenImageId?: string | null

    @Field(() => BlueprintGoldenImageSummary, { nullable: true })
      goldenImage?: BlueprintGoldenImageSummary | null

    @Field(() => Boolean, { nullable: true })
      thinProvisioned?: boolean

    @Field(() => Boolean, { nullable: true })
      copyOnWrite?: boolean

    @Field(() => Boolean, { nullable: true })
      gpuEnabled?: boolean

    @Field(() => String, { nullable: true })
      gpuMode?: string

    @Field(() => String, { nullable: true })
      gpuVendor?: string

    @Field(() => Int, { nullable: true })
      gpuVramMinMb?: number | null

    @Field(() => Int, { nullable: true })
      gpuVramMaxMb?: number | null

    @Field(() => String, { nullable: true })
      gpuScheduling?: string

    @Field(() => String, { nullable: true })
      gpuEncoder?: string

    @Field(() => String, { nullable: true })
      displayMaxRes?: string

    @Field(() => Int, { nullable: true })
      displayFps?: number

    @Field(() => Int, { nullable: true })
      displayMonitors?: number

    @Field(() => String, { nullable: true })
      displayCodec?: string

    @Field(() => String, { nullable: true })
      status?: string

    @Field(() => Int, { nullable: true })
      estimatedBootSec?: number | null

    @Field(() => [MachineTemplateApplicationLink], { nullable: true })
      applications?: MachineTemplateApplicationLink[]

    @Field(() => [MachineTemplateScriptLink], { nullable: true })
      scripts?: MachineTemplateScriptLink[]
}

@InputType()
export class MachineTemplateOrderBy {
    @Field(() => MachineTemplateOrderByEnum, { nullable: true })
      fieldName: MachineTemplateOrderByEnum | undefined

    @Field(() => OrderByDirection, { nullable: true })
      direction: OrderByDirection | undefined
}

// MachineTemplateOrderByField enum
export enum MachineTemplateOrderByEnum {
    ID = 'id',
    NAME = 'name',
    CORES = 'cores',
    RAM = 'ram',
    STORAGE = 'storage',
    CREATED_AT = 'createdAt'
}

registerEnumType(MachineTemplateOrderByEnum, {
  name: 'MachineTemplateOrderByField',
  description: 'The field to order machine templates by'
})

@InputType()
export class TemplateApplicationInput {
    @Field(() => ID)
      applicationId: string = ''

    @Field(() => GraphQLJSONObject, { nullable: true })
      parameters?: Record<string, unknown>
}

@InputType()
export class TemplateScriptInput {
    @Field(() => ID)
      scriptId: string = ''

    @Field(() => Int, { nullable: true, defaultValue: 0 })
      order?: number

    @Field(() => GraphQLJSONObject, { nullable: true })
      inputValues?: Record<string, unknown>
}

@InputType()
export class MachineTemplateInputType {
    @Field(() => String, { description: 'The name of the machine template' })
      name: string = ''

    @Field(() => String, { description: 'A brief description of the machine template' })
      description: string = ''

    @Field(() => Int, { description: 'The number of cores for the machine' })
      cores: number = 0

    @Field(() => Int, { description: 'The amount of RAM (in GB) for the machine' })
      ram: number = 0

    @Field(() => Int, { description: 'The storage space (in GB) for the machine' })
      storage: number = 0

    @Field(() => ID, { nullable: true, description: 'The ID of the category for the machine template' })
      categoryId: string | null = null

    @Field(() => String, { nullable: true, description: 'Canonical OS key: \'windows10\' | \'windows11\' | \'ubuntu\' | \'fedora\'. Required by the UI for new blueprints.' })
      osType?: string | null

    @Field(() => String, { nullable: true, description: 'Desktop wallpaper path/URL applied on first boot.' })
      wallpaperUrl?: string | null

    @Field(() => String, { nullable: true, description: 'Power plan token: \'balanced\' | \'high-performance\' | \'power-saver\'.' })
      powerPlan?: string | null

    @Field(() => Boolean, { nullable: true, description: 'Enable full-disk encryption (BitLocker on Windows, LUKS on Linux — LUKS is not yet wired).' })
      encryptDisk?: boolean

    @Field(() => ID, { nullable: true, description: 'Optional sealed golden image linked to this blueprint.' })
      goldenImageId?: string | null

    @Field(() => Boolean, { nullable: true, description: 'Use thin-provisioned qcow2 storage allocation.' })
      thinProvisioned?: boolean

    @Field(() => Boolean, { nullable: true, description: 'Use Copy-on-Write linked clones when backed by a golden image.' })
      copyOnWrite?: boolean

    @Field(() => Boolean, { nullable: true, description: 'Enable hardware GPU acceleration (InfiniGPU shared or VFIO passthrough).' })
      gpuEnabled?: boolean

    @Field(() => String, { nullable: true, description: 'GPU mode: \'none\' | \'shared\' | \'vfio\'.' })
      gpuMode?: string

    @Field(() => String, { nullable: true, description: 'Preferred GPU vendor: \'auto\' | \'nvidia\' | \'amd\' | \'intel\'.' })
      gpuVendor?: string

    @Field(() => Int, { nullable: true, description: 'Guaranteed minimum VRAM slice in MB (512–65536).' })
      gpuVramMinMb?: number | null

    @Field(() => Int, { nullable: true, description: 'Maximum elastic VRAM burst in MB (512–65536).' })
      gpuVramMaxMb?: number | null

    @Field(() => String, { nullable: true, description: 'GPU scheduling policy: \'time-sliced\' | \'exclusive\'.' })
      gpuScheduling?: string

    @Field(() => String, { nullable: true, description: 'Hardware video encoder: \'auto\' | \'nvenc\' | \'vaapi\' | \'software\'.' })
      gpuEncoder?: string

    @Field(() => String, { nullable: true, description: 'Maximum virtual display resolution (e.g. \'1920x1080\', \'2560x1440\', \'3840x2160\').' })
      displayMaxRes?: string

    @Field(() => Int, { nullable: true, description: 'Target frame rate (30, 60, 120).' })
      displayFps?: number

    @Field(() => Int, { nullable: true, description: 'Maximum supported virtual monitors (1–4).' })
      displayMonitors?: number

    @Field(() => String, { nullable: true, description: 'Preferred display stream codec: \'h264\' | \'h265\' | \'av1\'.' })
      displayCodec?: string

    @Field(() => String, { nullable: true, description: 'Blueprint lifecycle status: \'draft\' | \'active\' | \'archived\'.' })
      status?: string

    @Field(() => [TemplateApplicationInput], { nullable: true, description: 'Apps preinstalled on every VM from this blueprint.' })
      applications?: TemplateApplicationInput[]

    @Field(() => [TemplateScriptInput], { nullable: true, description: 'FIRST_BOOT scripts run on every VM from this blueprint.' })
      scripts?: TemplateScriptInput[]
}
