import { Field, ID, InputType, Int, ObjectType, registerEnumType } from 'type-graphql'
import { GraphQLJSONObject } from 'graphql-type-json'
import { AuditActorType, AuditSeverity, AuditStatus } from '@prisma/client'

registerEnumType(AuditActorType, {
  name: 'AuditActorType'
})

registerEnumType(AuditStatus, {
  name: 'AuditStatus'
})

registerEnumType(AuditSeverity, {
  name: 'AuditSeverity'
})

export { AuditActorType, AuditStatus, AuditSeverity }

@ObjectType()
export class AuditEventType {
  @Field(() => ID)
    id!: string

  @Field(() => String)
    seq!: string

  @Field(() => Date)
    timestamp!: Date

  @Field(() => AuditActorType)
    actorType!: AuditActorType

  @Field(() => String, { nullable: true })
    actorId?: string | null

  @Field(() => String, { nullable: true })
    actorEmail?: string | null

  @Field(() => String, { nullable: true })
    actorName?: string | null

  @Field(() => String, { nullable: true })
    actorRole?: string | null

  @Field(() => String, { nullable: true })
    ipAddress?: string | null

  @Field(() => String, { nullable: true })
    userAgent?: string | null

  @Field(() => String, { nullable: true })
    requestId?: string | null

  @Field(() => String)
    action!: string

  @Field(() => String)
    category!: string

  @Field(() => String, { nullable: true })
    resourceType?: string | null

  @Field(() => String, { nullable: true })
    resourceId?: string | null

  @Field(() => String, { nullable: true })
    resourceName?: string | null

  @Field(() => String, { nullable: true })
    departmentId?: string | null

  @Field(() => String, { nullable: true })
    departmentName?: string | null

  @Field(() => AuditStatus)
    status!: AuditStatus

  @Field(() => AuditSeverity)
    severity!: AuditSeverity

  @Field(() => String)
    summary!: string

  @Field(() => String, { nullable: true })
    errorMessage?: string | null

  @Field(() => GraphQLJSONObject, { nullable: true })
    changes?: Record<string, unknown> | null

  @Field(() => GraphQLJSONObject, { nullable: true })
    metadata?: Record<string, unknown> | null

  @Field(() => String, { nullable: true })
    prevHash?: string | null

  @Field(() => String, { nullable: true })
    eventHash?: string | null
}

@ObjectType()
export class AuditCursor {
  @Field(() => Date)
    timestamp!: Date

  @Field(() => ID)
    id!: string
}

@InputType()
export class AuditCursorInput {
  @Field(() => Date)
    timestamp!: Date

  @Field(() => ID)
    id!: string
}

@InputType()
export class AuditEventFilterInput {
  @Field(() => Date, { nullable: true })
    from?: Date | null

  @Field(() => Date, { nullable: true })
    to?: Date | null

  @Field(() => String, { nullable: true })
    actorId?: string | null

  @Field(() => String, { nullable: true })
    actorEmail?: string | null

  @Field(() => String, { nullable: true })
    action?: string | null

  @Field(() => [String], { nullable: true })
    actions?: string[] | null

  @Field(() => String, { nullable: true })
    category?: string | null

  @Field(() => [String], { nullable: true })
    categories?: string[] | null

  @Field(() => String, { nullable: true })
    resourceType?: string | null

  @Field(() => String, { nullable: true })
    resourceId?: string | null

  @Field(() => String, { nullable: true })
    departmentId?: string | null

  @Field(() => AuditStatus, { nullable: true })
    status?: AuditStatus | null

  @Field(() => [AuditStatus], { nullable: true })
    statuses?: AuditStatus[] | null

  @Field(() => AuditSeverity, { nullable: true })
    severity?: AuditSeverity | null

  @Field(() => String, { nullable: true })
    requestId?: string | null

  @Field(() => String, { nullable: true })
    search?: string | null
}

@ObjectType()
export class AuditEventConnection {
  @Field(() => [AuditEventType])
    items!: AuditEventType[]

  @Field(() => AuditCursor, { nullable: true })
    nextCursor?: AuditCursor | null

  @Field(() => Boolean)
    hasMore!: boolean

  @Field(() => Int, { nullable: true, description: 'Exact matching event count.' })
    totalCount?: number | null
}

@ObjectType({ description: 'Cryptographic SHA-256 hash-chain integrity verification result.' })
export class AuditChainVerificationType {
  @Field(() => Boolean)
    ok!: boolean

  @Field(() => Int)
    checkedRows!: number

  @Field(() => String, { nullable: true })
    firstSeq?: string | null

  @Field(() => String, { nullable: true })
    lastSeq?: string | null

  @Field(() => String, { nullable: true })
    firstBrokenSeq?: string | null

  @Field(() => String, { nullable: true })
    reason?: string | null
}
