with base as (
  select id, status, priority, length(description) as description_length, length(lead) as lead_length, properties
  from workspace_projects
),
shape as (
  select
    count(*) as total,
    count(*) filter (where status not in ('backlog','planned','started','paused','completed','canceled')) as invalid_status,
    count(*) filter (where priority not in ('none','urgent','high','normal','low')) as invalid_priority,
    count(*) filter (where description_length > 50000) as description_over_output_limit,
    count(*) filter (where lead_length > 255) as lead_over_output_limit,
    count(*) filter (where properties is null or jsonb_typeof(properties) <> 'object') as properties_not_object,
    count(*) filter (where jsonb_typeof(properties) = 'object' and not properties ? 'color') as missing_color,
    count(*) filter (where jsonb_typeof(properties) = 'object' and not properties ? 'members') as missing_members,
    count(*) filter (where jsonb_typeof(properties) = 'object' and not properties ? 'labels') as missing_labels,
    count(*) filter (where jsonb_typeof(properties) = 'object' and not properties ? 'dependencyIds') as missing_dependency_ids,
    count(*) filter (where jsonb_typeof(properties) = 'object' and not properties ? 'milestones') as missing_milestones,
    count(*) filter (where jsonb_typeof(properties->'color') <> 'string' or properties->>'color' not in ('green','purple','yellow','gray')) as invalid_color,
    count(*) filter (where properties ? 'health' and (jsonb_typeof(properties->'health') <> 'string' or properties->>'health' not in ('none','onTrack','atRisk','offTrack'))) as invalid_health,
    count(*) filter (where jsonb_typeof(properties->'members') <> 'array') as members_not_array,
    count(*) filter (where jsonb_typeof(properties->'labels') <> 'array') as labels_not_array,
    count(*) filter (where jsonb_typeof(properties->'dependencyIds') <> 'array') as dependency_ids_not_array,
    count(*) filter (where jsonb_typeof(properties->'milestones') <> 'array') as milestones_not_array,
    count(*) filter (where jsonb_typeof(properties->'labels') = 'array' and jsonb_array_length(properties->'labels') > 20) as labels_over_20,
    count(*) filter (where jsonb_typeof(properties->'dependencyIds') = 'array' and jsonb_array_length(properties->'dependencyIds') > 50) as dependency_ids_over_50,
    count(*) filter (where jsonb_typeof(properties->'milestones') = 'array' and jsonb_array_length(properties->'milestones') > 50) as milestones_over_50
  from base
),
member_rows as (
  select b.id, value as raw, value#>>'{}' as value
  from base b cross join lateral jsonb_array_elements(case when jsonb_typeof(b.properties->'members') = 'array' then b.properties->'members' else '[]'::jsonb end)
),
member_stats as (
  select
    count(*) filter (where jsonb_typeof(raw) <> 'string' or value is null or length(value) = 0 or length(value) > 255) as invalid_member_values,
    count(*) as member_values
  from member_rows
),
member_duplicates as (
  select count(*) as projects_with_duplicate_members from (
    select id from member_rows group by id having count(*) <> count(distinct value)
  ) duplicates
),
label_rows as (
  select b.id, value as raw, value#>>'{}' as value
  from base b cross join lateral jsonb_array_elements(case when jsonb_typeof(b.properties->'labels') = 'array' then b.properties->'labels' else '[]'::jsonb end)
),
label_stats as (
  select count(*) filter (where jsonb_typeof(raw) <> 'string' or value is null or length(value) = 0 or length(value) > 50) as invalid_label_values from label_rows
),
label_duplicates as (
  select count(*) as projects_with_duplicate_labels from (
    select id from label_rows group by id having count(*) <> count(distinct value)
  ) duplicates
),
dependency_rows as (
  select b.id, value as raw, value#>>'{}' as value
  from base b cross join lateral jsonb_array_elements(case when jsonb_typeof(b.properties->'dependencyIds') = 'array' then b.properties->'dependencyIds' else '[]'::jsonb end)
),
dependency_stats as (
  select count(*) filter (where jsonb_typeof(raw) <> 'string' or value !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') as invalid_dependency_ids from dependency_rows
),
dependency_duplicates as (
  select count(*) as projects_with_duplicate_dependencies from (
    select id from dependency_rows group by id having count(*) <> count(distinct value)
  ) duplicates
),
milestone_rows as (
  select b.id, value as milestone
  from base b cross join lateral jsonb_array_elements(case when jsonb_typeof(b.properties->'milestones') = 'array' then b.properties->'milestones' else '[]'::jsonb end)
),
milestone_stats as (
  select
    count(*) filter (where jsonb_typeof(milestone) <> 'object') as milestones_not_object,
    count(*) filter (where jsonb_typeof(milestone) = 'object' and (jsonb_typeof(milestone->'id') <> 'string' or milestone->>'id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')) as invalid_milestone_ids,
    count(*) filter (where jsonb_typeof(milestone) = 'object' and (jsonb_typeof(milestone->'name') <> 'string' or length(milestone->>'name') = 0 or length(milestone->>'name') > 200)) as invalid_milestone_names,
    count(*) filter (where jsonb_typeof(milestone) = 'object' and (jsonb_typeof(milestone->'targetDate') <> 'string' or (milestone->>'targetDate' <> '' and milestone->>'targetDate' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'))) as invalid_milestone_dates,
    count(*) filter (where jsonb_typeof(milestone) = 'object' and jsonb_typeof(milestone->'completed') <> 'boolean') as invalid_milestone_completed
  from milestone_rows
),
milestone_duplicates as (
  select count(*) as projects_with_duplicate_milestone_ids from (
    select id from milestone_rows where jsonb_typeof(milestone) = 'object' group by id having count(*) <> count(distinct milestone->>'id')
  ) duplicates
)
select row_to_json(results) as audit from (
  select shape.*, member_stats.*, member_duplicates.*, label_stats.*, label_duplicates.*, dependency_stats.*, dependency_duplicates.*, milestone_stats.*, milestone_duplicates.*
  from shape, member_stats, member_duplicates, label_stats, label_duplicates, dependency_stats, dependency_duplicates, milestone_stats, milestone_duplicates
) results
