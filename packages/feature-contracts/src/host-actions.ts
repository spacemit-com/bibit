/**
 * A reference to something the host knows how to resolve. Features pass these
 * instead of host routes, ids or paths, so a Feature never has to understand
 * another Feature's internals to hand it a piece of context.
 */
export interface FeatureResourceRefV1 {
  namespace: string
  type: string
  id: string
}

/**
 * Where the host should take the user, expressed in host terms.
 *
 * A Feature names one of its own registered contributions and, optionally, a
 * location inside it. It never names a Feature id or a raw URL: the host binds
 * the source Feature from the trusted manifest, so this target can only ever
 * reach contributions the calling Feature declared itself.
 */
export interface FeatureContributionTargetV1 {
  /**
   * Which contribution list the id belongs to. The id is unique per Feature
   * across pages and settings, so the kind is what keeps the destination route
   * unambiguous.
   */
  kind: 'page' | 'settings'
  /** The `id` of a contribution the calling Feature declared in its manifest. */
  contributionId: string
  /**
   * A location relative to the registered contribution path. Absolute paths,
   * `..` segments, query/hash/control characters and percent encoding are
   * rejected; the host composes the route itself.
   */
  subpath?: string
  /**
   * Search params for the destination route. The host copies and bounds these;
   * they are never concatenated into a route string by the caller.
   */
  search?: Readonly<Record<string, string | readonly string[]>>
}

export type FeatureHostActionErrorCodeV1 =
  | 'NOT_GRANTED'
  | 'UNSUPPORTED'
  | 'INVALID_INPUT'
  | 'FAILED'

export interface FeatureHostActionErrorV1 {
  code: FeatureHostActionErrorCodeV1
  message: string
  retryable?: boolean
}

/**
 * Every host action answers with the same three outcomes, so a Feature can tell
 * a user cancellation from a refusal or a host failure instead of guessing from
 * a rejection reason alone.
 */
export type FeatureHostActionResultV1 =
  | { status: 'completed' }
  | { status: 'cancelled' }
  | { status: 'rejected'; error: FeatureHostActionErrorV1 }

/**
 * Actions a Feature may ask the host to perform outside its own surface.
 * Adding one means adding an entry here and a host implementation; the host
 * rejects any action it does not know, so a Feature cannot reach for something
 * that was never agreed on.
 */
export interface FeatureHostActionRegistryV1 {
  /**
   * Open a new conversation, optionally bound to a target such as an expert.
   * Creating a new conversation is the whole point of the action, so the host
   * is never free to interpret this as reusing an existing one.
   */
  'conversation.create': {
    input: {
      target?: FeatureResourceRefV1
    }
  }
  /**
   * Open a new conversation with content already staged for the user: an
   * optional expert, optional temporary skills, and optional draft text.
   *
   * Two things this action guarantees, so a Feature never has to guess:
   * it always creates a new conversation, and it never sends anything. The
   * staged draft waits in the input box until the user edits and sends it.
   */
  'conversation.compose': {
    input: {
      target?: FeatureResourceRefV1
      skills?: FeatureResourceRefV1[]
      prompt?: string
    }
  }
  /**
   * Take the user to one of the calling Feature's own registered contributions:
   * a page or settings entry, at an optional relative subpath, with optional
   * search params.
   *
   * The input deliberately carries no Feature id and no URL. The host binds the
   * source Feature from its trusted manifest and resolves the contribution in
   * the live registry, so a Feature can neither name another Feature's surface
   * nor hand the host a route to follow.
   */
  'feature.open': {
    input: {
      target: FeatureContributionTargetV1
    }
  }
}
