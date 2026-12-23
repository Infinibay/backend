import { Field, Float, ID, InputType, Int, ObjectType } from 'type-graphql'
import { GraphQLJSONObject } from 'graphql-type-json'

@ObjectType()
export class ClusterQuorumStatusType {
  @Field(() => Boolean)
    healthy!: boolean

  @Field(() => String)
    status!: string

  @Field(() => Int)
    activeMembers!: number

  @Field(() => Int)
    totalMembers!: number

  @Field(() => String, { nullable: true })
    message?: string | null
}

@ObjectType()
export class ClusterVipStatusType {
  @Field(() => String, { nullable: true })
    address?: string | null

  @Field(() => String, { nullable: true })
    ownerNode?: string | null

  @Field(() => Boolean)
    active!: boolean
}

@ObjectType()
export class ClusterDbReplicaStatusType {
  @Field(() => String)
    name!: string

  @Field(() => String)
    state!: string

  @Field(() => Float, { nullable: true })
    lagBytes?: number | null

  @Field(() => Int, { nullable: true })
    lagMs?: number | null
}

@ObjectType()
export class ClusterDatabaseStatusType {
  @Field(() => Boolean)
    healthy!: boolean

  @Field(() => String, { nullable: true })
    primaryNode?: string | null

  @Field(() => [ClusterDbReplicaStatusType])
    replicas!: ClusterDbReplicaStatusType[]
}

@ObjectType()
export class ClusterSharedStorageStatusType {
  @Field(() => Boolean)
    enabled!: boolean

  @Field(() => String)
    provider!: string

  @Field(() => String, { nullable: true })
    mountPath?: string | null

  @Field(() => String, { nullable: true })
    nfsVersion?: string | null

  @Field(() => Float, { nullable: true })
    totalBytes?: number | null

  @Field(() => Float, { nullable: true })
    freeBytes?: number | null

  @Field(() => Boolean)
    connected!: boolean

  @Field(() => String, { nullable: true })
    warning?: string | null
}

@ObjectType()
export class StrandedMachineSummaryType {
  @Field(() => ID)
    id!: string

  @Field(() => String)
    name!: string

  @Field(() => String, { nullable: true })
    nodeId?: string | null
}

@ObjectType()
export class ClusterHaNodeSummaryType {
  @Field(() => ID)
    id!: string

  @Field(() => String)
    name!: string

  @Field(() => String)
    role!: string

  @Field(() => String)
    status!: string

  @Field(() => String)
    health!: string

  @Field(() => Boolean)
    maintenanceMode!: boolean

  @Field(() => String)
    haFencingMode!: string

  @Field(() => Date, { nullable: true })
    fencedAt?: Date | null

  @Field(() => Date, { nullable: true })
    leaseExpiresAt?: Date | null

  @Field(() => Date, { nullable: true })
    lastHeartbeat?: Date | null

  @Field(() => Boolean)
    isGateway!: boolean

  @Field(() => [String])
    gatewayDepartments!: string[]

  @Field(() => Int)
    strandedMachineCount!: number

  @Field(() => [StrandedMachineSummaryType])
    strandedMachines!: StrandedMachineSummaryType[]

  @Field(() => Boolean)
    hasBmcConfig!: boolean

  @Field(() => String, { nullable: true })
    bmcUrl?: string | null

  @Field(() => String, { nullable: true })
    bmcSystemId?: string | null

  @Field(() => Boolean)
    bmcInsecureSkipVerify!: boolean

  @Field(() => Int)
    gpuCount!: number

  @Field(() => Boolean)
    drained!: boolean

  @Field(() => GraphQLJSONObject, { nullable: true })
    labels?: Record<string, unknown> | null
}

@ObjectType()
export class ClusterHaStatusType {
  @Field(() => String)
    clusterMode!: string

  @Field(() => Boolean)
    isLeader!: boolean

  @Field(() => ClusterQuorumStatusType)
    quorum!: ClusterQuorumStatusType

  @Field(() => ClusterVipStatusType)
    vip!: ClusterVipStatusType

  @Field(() => ClusterDatabaseStatusType)
    database!: ClusterDatabaseStatusType

  @Field(() => ClusterSharedStorageStatusType)
    sharedStorage!: ClusterSharedStorageStatusType

  @Field(() => [ClusterHaNodeSummaryType])
    nodes!: ClusterHaNodeSummaryType[]

  @Field(() => Int)
    totalStrandedMachines!: number
}

@InputType()
export class BmcConfigInput {
  @Field(() => String)
    url!: string

  @Field(() => String, { nullable: true })
    username?: string | null

  @Field(() => String, { nullable: true })
    password?: string | null

  @Field(() => String, { nullable: true })
    systemId?: string | null

  @Field(() => Boolean, { nullable: true })
    insecureSkipVerify?: boolean | null
}

@ObjectType()
export class HaRecoveryResultType {
  @Field(() => Boolean)
    success!: boolean

  @Field(() => ID)
    nodeId!: string

  @Field(() => Int)
    recoveredCount!: number

  @Field(() => Int)
    failedCount!: number

  @Field(() => [ID])
    recoveredMachineIds!: string[]

  @Field(() => [String])
    errors!: string[]
}

@ObjectType()
export class HaJoinCommandResultType {
  @Field(() => String)
    command!: string

  @Field(() => String)
    role!: string

  @Field(() => String)
    vip!: string

  @Field(() => String)
    token!: string

  @Field(() => Date)
    expiresAt!: Date

  @Field(() => String, { nullable: true })
    sasHint?: string | null
}
