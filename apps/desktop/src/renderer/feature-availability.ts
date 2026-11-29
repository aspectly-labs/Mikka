import { useSyncExternalStore } from 'react'
import { useTranslations } from '@/lib/intl/i18n-client'
import { featureAvailability, gatedFeatureEnabled, gatedFeatures, killSwitches, releaseFlagEnabled, upcomingFeatures, type GatedFeature, type ReleaseFlag, type UpcomingFeature } from '@/lib/feature-flags'
import { getClientConfiguration, subscribeClientConfiguration } from './client-configuration'

function useFeatures() {
  return useSyncExternalStore(subscribeClientConfiguration, getClientConfiguration, getClientConfiguration).features
}

export function useFeatureAvailability(feature: UpcomingFeature) {
  const t = useTranslations()
  const availability = featureAvailability(feature, useFeatures().flags[upcomingFeatures[feature].key])
  return { ...availability, reason: t(availability.reason as never) }
}

export function useGatedFeature(feature: GatedFeature) {
  return gatedFeatureEnabled(useFeatures().flags[gatedFeatures[feature].key])
}

export function useReleaseFlag(key: ReleaseFlag) {
  return releaseFlagEnabled(key, useFeatures().flags[key])
}

export function useCloudComputer() { return useFeatures().cloudComputer }
export function useComputerTab() { return useFeatures().flags[killSwitches.computerTab] !== true }
