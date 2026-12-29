import { ObjectType, Field, Int } from 'type-graphql'

@ObjectType()
export class DyummyType {
  @Field(() => String)
    value: string = ''
}

/** One first-run onboarding step and whether it is satisfied. */
@ObjectType()
export class SetupStepType {
  @Field(() => String)
    key: string = ''

  @Field(() => String)
    label: string = ''

  @Field(() => Boolean)
    done: boolean = false
}

/** First-run setup status driving the /setup redirect gate and wizard. */
@ObjectType()
export class SetupStatusType {
  /** True once completeSetup has run — /setup is then closed forever. */
  @Field(() => Boolean)
    completed: boolean = false

  /** pending | in_progress | completed */
  @Field(() => String)
    phase: string = 'pending'

  /** Admin was seeded with the insecure dev default → force a password change. */
  @Field(() => Boolean)
    devModeAdmin: boolean = false

  /** True when setup is open and zero users exist → /setup creates the first Super Admin. */
  @Field(() => Boolean)
    needsAdminSetup: boolean = false

  @Field(() => [SetupStepType])
    steps: SetupStepType[] = []

  /** Fresh access JWT issued when setupCreateInitialAdmin or setupChangeAdminPassword signs in mid-wizard. */
  @Field(() => String, { nullable: true })
    accessToken?: string | null

  /** Fresh refresh token issued alongside accessToken so silent refresh works seamlessly. */
  @Field(() => String, { nullable: true })
    refreshToken?: string | null

  /** Access token lifetime in seconds. */
  @Field(() => Int, { nullable: true })
    expiresIn?: number | null
}
