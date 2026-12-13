-- SVCC portal data. Each tab of the old Google Sheet is one row in gs_sheet; its rows are in gs_rows (one JSON array per sheet row).
create sequence if not exists gs_seq;

create table if not exists gs_sheet (
  sid bigserial primary key,
  name text not null unique,
  pos int not null default 0,
  epoch bigint not null default 0,   -- goes up when rows are deleted / inserted / the tab is cleared
  seq bigint not null default 0,     -- last change
  nrows int not null default 0,
  meta jsonb not null default '{}'::jsonb
);

create table if not exists gs_rows (
  sid bigint not null references gs_sheet(sid) on delete cascade,
  r int not null,                    -- 0 = first row of the tab (the header)
  v jsonb not null,
  seq bigint not null default 0,
  primary key (sid, r)
);
create index if not exists gs_rows_seq on gs_rows (sid, seq);

-- P = script properties, C = cache (with expiry)
create table if not exists gs_kv (
  scope text not null,
  k text not null,
  v text,
  exp timestamptz,
  primary key (scope, k)
);
create index if not exists gs_kv_exp on gs_kv (exp) where exp is not null;

-- uploaded files (task files, signatures...). The bytes are in Storage, bucket "portal-files".
create table if not exists gs_files (
  id text primary key,
  folder text not null default '',
  name text not null default 'file',
  mime text not null default 'application/octet-stream',
  size int not null default 0,
  created timestamptz not null default now()
);
create index if not exists gs_files_folder on gs_files (folder);

-- nobody reads these tables directly from the internet: only the portal server (Edge Function) does
alter table gs_sheet enable row level security;
alter table gs_rows enable row level security;
alter table gs_kv enable row level security;
alter table gs_files enable row level security;

insert into storage.buckets (id, name, public) values ('portal-files', 'portal-files', false) on conflict (id) do nothing;
