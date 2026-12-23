import { Field, ID, Int, ObjectType } from 'type-graphql'
import { GraphQLJSONObject } from 'graphql-type-json'

@ObjectType()
export class DiskType {
  @Field(() => ID)
    id!: string

  @Field(() => String)
    path!: string

  @Field(() => String)
    nodeId!: string

  @Field(() => String)
    status!: string

  @Field(() => Date)
    createdAt!: Date

  @Field(() => Date)
    updatedAt!: Date
}

@ObjectType()
export class NodeType {
  @Field(() => ID)
    id!: string

  @Field(() => String)
    name!: string

  // --- multi-node lifecycle (Phase 2) ---
  @Field(() => String)
    role!: string

  @Field(() => String)
    status!: string

  @Field(() => String, { nullable: true })
    address?: string | null

  @Field(() => String, { nullable: true })
    fingerprint?: string | null

  @Field(() => String)
    currentRaid!: string

  @Field(() => String, { nullable: true })
    nextRaid?: string | null

  @Field(() => GraphQLJSONObject)
    cpuFlags!: unknown

  @Field(() => Int)
    ram!: number

  @Field(() => Int)
    cores!: number

  @Field(() => Boolean)
    maintenanceMode!: boolean

  @Field(() => String)
    health!: string

  @Field(() => Int)
    diskCount!: number

  @Field(() => Int)
    healthyDiskCount!: number

  @Field(() => Int)
    availableCores!: number

  @Field(() => Int)
    availableRamGB!: number

  @Field(() => Int)
    machineCount!: number

  @Field(() => Int)
    runningMachineCount!: number

  // --- HA / Multi-node metadata (Spec 01) ---
  @Field(() => String)
    haFencingMode!: string

  @Field(() => Boolean)
    isGateway!: boolean

  @Field(() => [String])
    gatewayDepartmentNames!: string[]

  @Field(() => Int)
    strandedMachineCount!: number

  @Field(() => Int)
    gpuCount!: number

  @Field(() => Boolean)
    drained!: boolean

  @Field(() => GraphQLJSONObject, { nullable: true })
    labels?: Record<string, unknown> | null

  @Field(() => Date, { nullable: true })
    leaseExpiresAt?: Date | null

  @Field(() => Date, { nullable: true })
    fencedAt?: Date | null

  @Field(() => Date, { nullable: true })
    lastHeartbeat?: Date | null

  @Field(() => String, { nullable: true })
    bmcSystemId?: string | null

  @Field(() => Boolean)
    bmcInsecureSkipVerify!: boolean

  @Field(() => Date)
    createdAt!: Date

  @Field(() => Date)
    updatedAt!: Date

  @Field(() => [DiskType])
    disks!: DiskType[]
}

@ObjectType()
export class NodeInventorySummary {
  @Field(() => Int)
    totalNodes!: number

  @Field(() => Int)
    onlineNodes!: number

  @Field(() => Int)
    staleNodes!: number

  @Field(() => Int)
    totalCores!: number

  @Field(() => Int)
    totalRam!: number

  @Field(() => Int)
    totalDisks!: number
}

/**
 * A node awaiting SAS approval. `pairingCode` is the 6-digit code the master
 * computed for this join — the admin compares it against the code shown on the
 * node's own terminal before approving (Phase 2 double-verification).
 */
@ObjectType()
export class PendingNodeType {
  @Field(() => ID)
    id!: string

  @Field(() => String)
    name!: string

  @Field(() => String)
    role!: string

  @Field(() => String, { nullable: true })
    address?: string | null

  @Field(() => String, { nullable: true })
    fingerprint?: string | null

  @Field(() => String)
    pairingCode!: string

  @Field(() => Date)
    createdAt!: Date
}

@ObjectType()
export class DrainVmOutcomeType {
  @Field(() => ID)
    machineId!: string

  @Field(() => String)
    name!: string

  @Field(() => String, { nullable: true })
    targetNodeId?: string | null

  @Field(() => String, { nullable: true })
    reason?: string | null
}

@ObjectType()
export class NodeDrainResultType {
  @Field(() => Boolean)
    drained!: boolean

  @Field(() => Boolean)
    needsConfirmation!: boolean

  @Field(() => Int)
    runningCount!: number

  @Field(() => Int)
    total!: number

  @Field(() => [DrainVmOutcomeType])
    migrated!: DrainVmOutcomeType[]

  @Field(() => [DrainVmOutcomeType])
    failed!: DrainVmOutcomeType[]
}
