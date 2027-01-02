-- Verification query for locking strategy experiments:
-- Counts seats with more than one active (PENDING or CONFIRMED) booking.
SELECT
  COUNT(*) FILTER (WHERE active_count > 1)::int AS oversold_seats,
  COALESCE(SUM(active_count), 0)::int AS total_active_bookings,
  COUNT(*) FILTER (WHERE active_count >= 1)::int AS seats_with_bookings
FROM (
  SELECT seat_id, COUNT(*)::int AS active_count
  FROM bookings
  WHERE status IN ('PENDING', 'CONFIRMED')
  GROUP BY seat_id
) per_seat;

-- Detailed breakdown of any oversold seats (empty when zero oversells):
SELECT seat_id, COUNT(*)::int AS active_bookings
FROM bookings
WHERE status IN ('PENDING', 'CONFIRMED')
GROUP BY seat_id
HAVING COUNT(*) > 1
ORDER BY active_bookings DESC;
