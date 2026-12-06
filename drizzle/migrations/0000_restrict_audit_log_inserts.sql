REVOKE INSERT ON TABLE public.audit_logs FROM authenticated;
DROP POLICY IF EXISTS "Service can insert audit logs" ON public.audit_logs;
CREATE POLICY "Service can insert audit logs"
ON public.audit_logs
FOR INSERT
TO service_role
WITH CHECK (true);