import { ObjectType, Field, Float, Int } from 'type-graphql'

@ObjectType()
export class GPU {
  @Field(() => String)
    pciBus: string = ''

  @Field(() => String)
    vendor: string = ''

  @Field(() => String)
    model: string = ''

  @Field(() => Float)
    memory: number = 0

  // Whether this GPU is ready for VFIO passthrough on the host.
  // False = wizard should disable selection and show the reason.
  @Field(() => Boolean)
    passthroughReady: boolean = false

  // Human-readable reason when passthroughReady=false (e.g. "Bound to nvidia, not vfio-pci").
  @Field(() => String, { nullable: true })
    passthroughBlockedReason?: string | null

  // InfiniGPU shared-GPU metadata & live telemetry
  @Field(() => String, { nullable: true })
    renderNode?: string | null

  @Field(() => Boolean, { nullable: true })
    sharedReady?: boolean | null

  @Field(() => Float, { nullable: true })
    vramTotalMb?: number | null

  @Field(() => Float, { nullable: true })
    vramUsedMb?: number | null

  @Field(() => Float, { nullable: true })
    vramUsableMb?: number | null

  @Field(() => Float, { nullable: true })
    vramReservedMinMb?: number | null

  @Field(() => Float, { nullable: true })
    vramAllocatedCurrentMb?: number | null

  @Field(() => Float, { nullable: true })
    vramBurstFreeMb?: number | null

  @Field(() => Float, { nullable: true })
    utilizationPercent?: number | null

  @Field(() => Int, { nullable: true })
    activeVmCount?: number | null

  @Field(() => Int, { nullable: true })
    maxSharedVms?: number | null
}

@ObjectType()
export class GpuPoolTelemetry {
  @Field(() => Boolean)
    enabled: boolean = false

  @Field(() => String)
    driDir: string = '/dev/dri'

  @Field(() => Int)
    maxVmsPerGpu: number = 4

  @Field(() => Int)
    totalGpus: number = 0

  @Field(() => Int)
    sharedReadyGpus: number = 0

  @Field(() => Float)
    totalVramMb: number = 0

  @Field(() => Float)
    usedVramMb: number = 0

  @Field(() => Float)
    totalUsableVramMb: number = 0

  @Field(() => Float)
    totalReservedMinVramMb: number = 0

  @Field(() => Float)
    totalBurstFreeVramMb: number = 0

  @Field(() => Int)
    totalActiveVms: number = 0

  @Field(() => Int)
    totalCapacityVms: number = 0

  @Field(() => [GPU])
    gpus: GPU[] = []
}

@ObjectType()
export class SystemResourceCPU {
  @Field(() => Float)
    total!: number

  @Field(() => Float)
    available!: number

  @Field(() => Float, { nullable: true })
    usagePercent?: number | null
}

@ObjectType()
export class SystemResourceMemory {
  @Field(() => Float)
    total!: number

  @Field(() => Float)
    available!: number
}

@ObjectType()
export class SystemResourceDisk {
  @Field(() => Float)
    total!: number

  @Field(() => Float)
    available!: number

  @Field(() => Float)
    used!: number
}

@ObjectType()
export class SystemResources {
  @Field(() => SystemResourceCPU)
    cpu!: SystemResourceCPU

  @Field(() => SystemResourceMemory)
    memory!: SystemResourceMemory

  @Field(() => SystemResourceDisk)
    disk!: SystemResourceDisk
}

@ObjectType()
export class SystemDiagnosticItemType {
  @Field(() => String)
    id!: string

  @Field(() => String)
    category!: string

  @Field(() => String)
    severity!: string

  @Field(() => String)
    title!: string

  @Field(() => String)
    description!: string

  @Field(() => String)
    fixAction!: string

  @Field(() => String)
    fixLabel!: string

  @Field(() => String, { nullable: true })
    targetId?: string | null

  @Field(() => Boolean)
    autoFixable!: boolean

  @Field(() => String, { nullable: true })
    href?: string | null
}

@ObjectType()
export class SelfHealResultType {
  @Field(() => Boolean)
    success!: boolean

  @Field(() => String)
    message!: string

  @Field(() => Int)
    fixedCount!: number
}
