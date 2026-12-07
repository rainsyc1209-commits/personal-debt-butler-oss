CREATE TABLE IF NOT EXISTS public.debt_sessions (
  id text PRIMARY KEY,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.debt_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.debt_sessions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.debt_sessions TO service_role;
