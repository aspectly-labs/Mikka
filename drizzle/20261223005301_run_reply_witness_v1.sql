-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #4072 Add the fixed run-reply index predicate without modifying stored history.
-- Do not replace this version in place while an index can depend on it.
CREATE FUNCTION public.mikka_run_reply_witness_v1(chunk jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN pg_catalog.jsonb_typeof(chunk->'id') = 'string'
  AND chunk->'transient' IS DISTINCT FROM 'true'::jsonb
  AND (chunk->>'type' IN ('text-start', 'text-end')
    OR (chunk->>'type' = 'text-delta'
        AND pg_catalog.jsonb_typeof(chunk->'delta') = 'string'
        AND pg_catalog.btrim(chunk->>'delta', U&'\0009\000a\000b\000c\000d\0020\00a0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200a\2028\2029\202f\205f\3000\feff') <> ''));
