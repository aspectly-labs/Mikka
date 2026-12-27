with artifact_stats as (
  select
    count(*) as total_artifacts,
    count(*) filter (where kind not in ('markdown','html')) as invalid_kind,
    count(*) filter (where engine not in ('native','open_artifact')) as invalid_engine,
    count(*) filter (where "artifactType" is not null and "artifactType" not in ('markdown','html','docs','slides','design','design-system','whiteboard','sheets','data','motion','page')) as invalid_artifact_type,
    count(*) filter (where length(title) = 0 or length(title) > 200) as invalid_title_length,
    count(*) filter (where "externalId" is not null and length("externalId") > 500) as external_id_over_output_limit,
    count(*) filter (where "latestVersion" is null or "latestVersion" < 1) as invalid_latest_version
  from artifacts
),
version_stats as (
  select
    count(*) as total_versions,
    count(*) filter (where version < 1) as invalid_version_numbers,
    count(*) filter (where length("authorName") = 0 or length("authorName") > 1000) as invalid_author_name_lengths,
    count(*) filter (where length("storageKey") = 0) as empty_storage_keys,
    count(*) filter (where length("sha256") <> 64) as non_sha256_length_hashes,
    count(*) filter (where size < 0) as negative_sizes
  from artifact_versions
),
per_artifact as (
  select "artifactId", count(*) as versions, max(version) as max_version
  from artifact_versions
  group by "artifactId"
),
version_distribution as (
  select
    coalesce(max(versions), 0) as max_versions_per_artifact,
    count(*) filter (where versions > 1000) as artifacts_over_1000_versions,
    count(*) filter (where versions <> max_version) as artifacts_with_version_gaps
  from per_artifact
)
select row_to_json(results) as audit from (
  select artifact_stats.*, version_stats.*, version_distribution.*
  from artifact_stats, version_stats, version_distribution
) results
