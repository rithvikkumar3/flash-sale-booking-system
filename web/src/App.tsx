import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiRequest, type BookingView, type EventSummary, type SeatItem, type User } from './api';

interface SectionDraft {
  name: string;
  rows: number;
  seatsPerRow: number;
  priceCents: number;
}

function effectiveSeatStatus(seat: SeatItem, serverNowMs: number): SeatItem['status'] {
  if (seat.status === 'HELD' && seat.expiresAt && Date.parse(seat.expiresAt) <= serverNowMs) {
    return 'AVAILABLE';
  }
  return seat.status;
}

export function App() {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  const [events, setEvents] = useState<EventSummary[]>([]);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [seats, setSeats] = useState<SeatItem[]>([]);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [nowTick, setNowTick] = useState(Date.now());
  const [bookings, setBookings] = useState<BookingView[]>([]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busySeatId, setBusySeatId] = useState<string | null>(null);
  const [busyPayBookingId, setBusyPayBookingId] = useState<string | null>(null);

  // Admin create event state
  const [newTitle, setNewTitle] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newStartsAt, setNewStartsAt] = useState('2027-08-01T19:00');
  const [sections, setSections] = useState<SectionDraft[]>([
    { name: 'VIP', rows: 2, seatsPerRow: 5, priceCents: 12000 },
    { name: 'Main', rows: 3, seatsPerRow: 8, priceCents: 6000 },
  ]);

  const seatVersionsRef = useRef<Map<string, number>>(new Map());

  const loadEvents = useCallback(async () => {
    const res = await apiRequest<{ events: EventSummary[] }>('/events');
    setEvents(res.events);
    setSelectedEventId((prev) => prev ?? res.events[0]?.id ?? null);
  }, []);

  const loadBookings = useCallback(async (authToken: string) => {
    const res = await apiRequest<{ bookings: BookingView[] }>('/bookings', { token: authToken });
    setBookings(res.bookings);
  }, []);

  const refreshSnapshot = useCallback(async (eventId: string) => {
    const res = await apiRequest<{
      seats: SeatItem[];
      serverTime: string;
    }>(`/events/${eventId}`);
    setServerOffsetMs(Date.parse(res.serverTime) - Date.now());
    const map = new Map<string, number>();
    for (const s of res.seats) {
      map.set(s.id, s.version);
    }
    seatVersionsRef.current = map;
    setSeats(res.seats);
  }, []);

  // Silent session refresh on mount
  useEffect(() => {
    void (async () => {
      try {
        const res = await apiRequest<{ user: User; accessToken: string }>('/auth/refresh', {
          method: 'POST',
        });
        setUser(res.user);
        setToken(res.accessToken);
        await loadBookings(res.accessToken);
      } catch {
        // not logged in
      }
      await loadEvents().catch(() => undefined);
    })();
  }, [loadBookings, loadEvents]);

  // 1-second UI tick to reflect server-time hold expiry accurately
  useEffect(() => {
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // Live SSE subscription + periodic snapshot repair refetch
  useEffect(() => {
    if (!selectedEventId) {
      setSeats([]);
      return;
    }

    const source = new EventSource(`/events/${selectedEventId}/stream`);

    source.addEventListener('snapshot', (ev) => {
      const data = JSON.parse((ev as MessageEvent<string>).data) as {
        serverTime: string;
        seats: SeatItem[];
      };
      setServerOffsetMs(Date.parse(data.serverTime) - Date.now());
      const verMap = new Map<string, number>();
      for (const seat of data.seats) {
        verMap.set(seat.id, seat.version);
      }
      seatVersionsRef.current = verMap;
      setSeats(data.seats);
    });

    source.addEventListener('seat', (ev) => {
      const update = JSON.parse((ev as MessageEvent<string>).data) as {
        seatId: string;
        status: SeatItem['status'];
        version: number;
        expiresAt: string | null;
      };
      const currentVersion = seatVersionsRef.current.get(update.seatId) ?? 0;
      if (update.version <= currentVersion) {
        return; // Ignore older or duplicate versions
      }
      seatVersionsRef.current.set(update.seatId, update.version);
      setSeats((prev) =>
        prev.map((s) =>
          s.id === update.seatId
            ? { ...s, status: update.status, version: update.version, expiresAt: update.expiresAt }
            : s,
        ),
      );
    });

    // Best-effort SSE repair: periodically refetch snapshot
    const repairTimer = setInterval(() => {
      void refreshSnapshot(selectedEventId).catch(() => undefined);
    }, 15_000);

    return () => {
      source.close();
      clearInterval(repairTimer);
    };
  }, [refreshSnapshot, selectedEventId]);

  const currentServerNowMs = nowTick + serverOffsetMs;

  const groupedSeats = useMemo(() => {
    const sectionsMap = new Map<string, SeatItem[]>();
    for (const seat of seats) {
      const list = sectionsMap.get(seat.section) ?? [];
      list.push(seat);
      sectionsMap.set(seat.section, list);
    }
    return Array.from(sectionsMap.entries());
  }, [seats]);

  async function handleAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const endpoint = authMode === 'login' ? '/auth/login' : '/auth/signup';
      const res = await apiRequest<{ user: User; accessToken: string }>(endpoint, {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      setUser(res.user);
      setToken(res.accessToken);
      setPassword('');
      await loadBookings(res.accessToken);
      setStatusMessage(`Signed in as ${res.user.email}`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Authentication failed');
    }
  }

  async function handleLogout() {
    await apiRequest('/auth/logout', { method: 'POST' }).catch(() => undefined);
    setUser(null);
    setToken(null);
    setBookings([]);
    setStatusMessage('Logged out');
  }

  async function handleHoldSeat(seat: SeatItem) {
    if (!token || !selectedEventId) {
      setErrorMessage('Please log in before holding a seat.');
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setBusySeatId(seat.id);
    try {
      const res = await apiRequest<{ booking: { id: string; expiresAt: string } }>(
        `/events/${selectedEventId}/holds`,
        {
          method: 'POST',
          token,
          headers: { 'Idempotency-Key': crypto.randomUUID() },
          body: JSON.stringify({ seatId: seat.id }),
        },
      );
      setStatusMessage(
        `Held Section ${seat.section} Row ${seat.row} Seat ${seat.number}. Complete payment before expiry.`,
      );
      await loadBookings(token);
      await loadEvents();
      void res;
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not hold seat');
    } finally {
      setBusySeatId(null);
    }
  }

  async function handlePayBooking(bookingId: string) {
    if (!token) return;
    setErrorMessage(null);
    setStatusMessage(null);
    setBusyPayBookingId(bookingId);
    try {
      const res = await apiRequest<{
        payment: { status: string };
        booking: { status: string };
      }>(`/bookings/${bookingId}/pay`, {
        method: 'POST',
        token,
        headers: { 'Idempotency-Key': crypto.randomUUID() },
      });
      setStatusMessage(`Payment ${res.payment.status} — Booking is now ${res.booking.status}.`);
      await loadBookings(token);
      await loadEvents();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Payment failed');
      await loadBookings(token).catch(() => undefined);
    } finally {
      setBusyPayBookingId(null);
    }
  }

  async function handleCreateEvent(e: React.FormEvent) {
    e.preventDefault();
    if (!token) return;
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const isoDate = new Date(newStartsAt).toISOString();
      const res = await apiRequest<{ event: EventSummary; seatCount: number }>('/admin/events', {
        method: 'POST',
        token,
        body: JSON.stringify({
          title: newTitle,
          description: newDesc,
          startsAt: isoDate,
          sections,
        }),
      });
      setNewTitle('');
      setNewDesc('');
      setSelectedEventId(res.event.id);
      await loadEvents();
      setStatusMessage(`Created "${res.event.title}" with ${res.seatCount} seats.`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to create event');
    }
  }

  return (
    <div className="container">
      <header className="topbar">
        <div>
          <h1>Flash-Sale Ticket Booking</h1>
          <p className="muted">Live seat map via SSE + atomic PostgreSQL holds</p>
        </div>

        {user ? (
          <div className="user-pill">
            <span>
              {user.email} ({user.role})
            </span>
            <button onClick={() => void handleLogout()}>Log out</button>
          </div>
        ) : (
          <form className="auth-form" onSubmit={(e) => void handleAuthSubmit(e)}>
            <select
              value={authMode}
              onChange={(e) => setAuthMode(e.target.value as 'login' | 'signup')}
            >
              <option value="login">Log in</option>
              <option value="signup">Sign up</option>
            </select>
            <input
              type="email"
              required
              placeholder="Email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <input
              type="password"
              required
              minLength={8}
              placeholder="Password (min 8)"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <button type="submit">{authMode === 'login' ? 'Log in' : 'Sign up'}</button>
          </form>
        )}
      </header>

      {statusMessage && <div className="banner success">{statusMessage}</div>}
      {errorMessage && <div className="banner error">{errorMessage}</div>}

      {user?.role === 'admin' && (
        <section className="card">
          <h2>Admin: Create Event</h2>
          <form className="admin-form" onSubmit={(e) => void handleCreateEvent(e)}>
            <input
              required
              placeholder="Event title"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
            />
            <input
              placeholder="Description"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
            />
            <input
              type="datetime-local"
              required
              value={newStartsAt}
              onChange={(e) => setNewStartsAt(e.target.value)}
            />
            <div className="sections-list">
              {sections.map((sec, idx) => (
                <div key={idx} className="section-row">
                  <input
                    placeholder="Section"
                    value={sec.name}
                    onChange={(e) =>
                      setSections((prev) =>
                        prev.map((s, i) => (i === idx ? { ...s, name: e.target.value } : s)),
                      )
                    }
                  />
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={sec.rows}
                    onChange={(e) =>
                      setSections((prev) =>
                        prev.map((s, i) =>
                          i === idx ? { ...s, rows: Number(e.target.value) } : s,
                        ),
                      )
                    }
                  />
                  <input
                    type="number"
                    min={1}
                    max={200}
                    value={sec.seatsPerRow}
                    onChange={(e) =>
                      setSections((prev) =>
                        prev.map((s, i) =>
                          i === idx ? { ...s, seatsPerRow: Number(e.target.value) } : s,
                        ),
                      )
                    }
                  />
                  <input
                    type="number"
                    min={0}
                    value={sec.priceCents}
                    onChange={(e) =>
                      setSections((prev) =>
                        prev.map((s, i) =>
                          i === idx ? { ...s, priceCents: Number(e.target.value) } : s,
                        ),
                      )
                    }
                  />
                </div>
              ))}
            </div>
            <button type="submit">Create Event</button>
          </form>
        </section>
      )}

      <main className="grid">
        <section className="card">
          <h2>Events</h2>
          {events.length === 0 ? (
            <p className="muted">No events yet. Sign in as admin to create one.</p>
          ) : (
            <ul className="event-list">
              {events.map((ev) => (
                <li key={ev.id}>
                  <button
                    className={`event-btn ${ev.id === selectedEventId ? 'active' : ''}`}
                    onClick={() => setSelectedEventId(ev.id)}
                  >
                    <strong>{ev.title}</strong>
                    <span>
                      {ev.availableSeats}/{ev.totalSeats} available
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}

          {user && (
            <>
              <h3>My Bookings</h3>
              {bookings.length === 0 ? (
                <p className="muted">No bookings yet.</p>
              ) : (
                <ul className="booking-list">
                  {bookings.map((b) => {
                    const expired =
                      b.status === 'PENDING' && Date.parse(b.expiresAt) <= currentServerNowMs;
                    const displayStatus = expired ? 'EXPIRED' : b.status;
                    return (
                      <li key={b.id} className="booking-item">
                        <div>
                          <strong>{b.eventTitle}</strong>
                          <div>
                            {b.section} Row {b.row} #{b.number} — ${(b.priceCents / 100).toFixed(2)}
                          </div>
                          <span className={`badge ${displayStatus.toLowerCase()}`}>
                            {displayStatus}
                          </span>
                        </div>
                        {displayStatus === 'PENDING' && (
                          <button
                            disabled={busyPayBookingId === b.id}
                            onClick={() => void handlePayBooking(b.id)}
                          >
                            {busyPayBookingId === b.id ? 'Paying...' : 'Pay Now'}
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </section>

        <section className="card">
          <div className="seat-header">
            <h2>Live Seat Map</h2>
            <div className="legend">
              <span className="dot available" /> Available
              <span className="dot held" /> Held
              <span className="dot booked" /> Booked
            </div>
          </div>

          {groupedSeats.length === 0 ? (
            <p className="muted">Select an event to view seats.</p>
          ) : (
            groupedSeats.map(([sectionName, sectionSeats]) => (
              <div key={sectionName} className="section-block">
                <h3>
                  {sectionName} (${((sectionSeats[0]?.priceCents ?? 0) / 100).toFixed(2)})
                </h3>
                <div className="seat-grid">
                  {sectionSeats.map((seat) => {
                    const status = effectiveSeatStatus(seat, currentServerNowMs);
                    const disabled = status !== 'AVAILABLE' || busySeatId === seat.id || !user;
                    return (
                      <button
                        key={seat.id}
                        disabled={disabled}
                        className={`seat ${status.toLowerCase()}`}
                        title={`${sectionName} Row ${seat.row} #${seat.number} (${status})`}
                        onClick={() => void handleHoldSeat(seat)}
                      >
                        {seat.row}-{seat.number}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </section>
      </main>
    </div>
  );
}
