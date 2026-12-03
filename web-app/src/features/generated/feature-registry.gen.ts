// This file is generated. Do not edit manually.
// Generator version: 1.0.0
// Canonical input SHA-256: 9f461d98908bb46fddb1666564125c41b6b686e4d87da0f6812442795078ced6

import type { FeatureManifestV1 } from '@bibit/feature-contracts'

export interface GeneratedFeatureRegistryEntry {
  readonly packageName: string
  readonly manifest: FeatureManifestV1
  readonly load: () => Promise<unknown>
}

export const featureRegistry = [

] as const satisfies readonly GeneratedFeatureRegistryEntry[]
