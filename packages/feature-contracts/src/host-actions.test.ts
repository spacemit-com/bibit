import { describe, expectTypeOf, it } from 'vitest'
import type {
  FeatureContributionTargetV1,
  FeatureHostActionRegistryV1,
} from './host-actions'

describe('Feature host actions contract', () => {
  it('describes feature.open as a host-resolved target only', () => {
    expectTypeOf<
      FeatureHostActionRegistryV1['feature.open']['input']
    >().toEqualTypeOf<{ target: FeatureContributionTargetV1 }>()
    expectTypeOf<keyof FeatureContributionTargetV1>().toEqualTypeOf<
      'kind' | 'contributionId' | 'subpath' | 'search'
    >()
    expectTypeOf<FeatureContributionTargetV1['kind']>().toEqualTypeOf<
      'page' | 'settings'
    >()
    expectTypeOf<
      FeatureContributionTargetV1['contributionId']
    >().toEqualTypeOf<string>()
    expectTypeOf<FeatureContributionTargetV1['subpath']>().toEqualTypeOf<
      string | undefined
    >()
    expectTypeOf<FeatureContributionTargetV1['search']>().toEqualTypeOf<
      Readonly<Record<string, string | readonly string[]>> | undefined
    >()
  })

  it('keeps the source Feature id out of the caller-controlled input', () => {
    // A caller can name a contribution, but never the Feature that owns it and
    // never a raw host route: the host binds both from the trusted manifest.
    expectTypeOf<
      keyof FeatureHostActionRegistryV1['feature.open']['input']
    >().toEqualTypeOf<'target'>()
  })
})
