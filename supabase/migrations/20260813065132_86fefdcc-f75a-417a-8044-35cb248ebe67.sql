DROP POLICY IF EXISTS "Authenticated users can view all progress for leaderboard" ON public.student_progress;

CREATE OR REPLACE VIEW public.leaderboard_scores
WITH (security_invoker = off) AS
SELECT user_id,
       COALESCE(SUM(points), 0)::int AS total_points,
       COUNT(DISTINCT question_title)::int AS solved_count
FROM public.student_progress
GROUP BY user_id;

REVOKE ALL ON public.leaderboard_scores FROM PUBLIC, anon;
GRANT SELECT ON public.leaderboard_scores TO authenticated;
GRANT ALL ON public.leaderboard_scores TO service_role;