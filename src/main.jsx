import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

const API_BASE = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '');
const MATCH_ID = 'demo';
const SCORE_CACHE_KEY = `krikbuzz-score:${MATCH_ID}`;
const SEQUENCE_KEY = `krikbuzz-seq:${MATCH_ID}`;
const readCachedScore = () => { try { const value = JSON.parse(localStorage.getItem(SCORE_CACHE_KEY) || 'null'); return value && Number.isSafeInteger(value.seq) ? value : null; } catch { return null; } };
const api = async (url, options = {}) => {
  const { skipAuth = false, ...requestOptions } = options;
  const token = localStorage.getItem('krikbuzz-token');
  const response = await fetch(`${API_BASE}${url}`, { ...requestOptions, headers: { 'Content-Type': 'application/json', ...(!skipAuth && token ? { Authorization: `Bearer ${token}` } : {}), ...requestOptions.headers } });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401 && token && !skipAuth && !url.startsWith('/api/auth/login') && !url.startsWith('/api/auth/signup')) {
    localStorage.removeItem('krikbuzz-token');
    localStorage.removeItem('krikbuzz-user');
    window.dispatchEvent(new CustomEvent('krikbuzz:auth-expired'));
  }
  if (!response.ok) throw new Error(body.error || 'Something went wrong.');
  return body;
};
const initials = (name = 'Fan') => name.split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase();

function App() {
  const [score, setScore] = useState(readCachedScore); const scoreRef = useRef(score); const [scoreStale, setScoreStale] = useState(true); const [scoreError, setScoreError] = useState(''); const [connected, setConnected] = useState(false); const [networkOnline, setNetworkOnline] = useState(navigator.onLine); const [user, setUser] = useState(null);
  const lastSeqRef = useRef(Math.max(score?.seq || 0, Number(localStorage.getItem(SEQUENCE_KEY)) || 0));
  const snapshotBusyRef = useRef(false); const snapshotRetryRef = useRef(null);
  const [chat, setChat] = useState([]); const [leaderboard, setLeaderboard] = useState([]); const [predictionState, setPredictionState] = useState(null); const [message, setMessage] = useState(''); const [question, setQuestion] = useState(''); const [answer, setAnswer] = useState(''); const [authOpen, setAuthOpen] = useState(false); const [authMode, setAuthMode] = useState('login'); const [notice, setNotice] = useState(''); const [busy, setBusy] = useState(false); const [pick, setPick] = useState(null); const [activeTab, setActiveTab] = useState('live'); const [profileOpen, setProfileOpen] = useState(false); const [showPassword, setShowPassword] = useState(false);
  useEffect(() => {
    const token = localStorage.getItem('krikbuzz-token');
    if (!token) return;
    api('/api/auth/me').then(({ user: restored }) => {
      localStorage.setItem('krikbuzz-user', JSON.stringify(restored));
      setUser(restored);
    }).catch(() => {
      localStorage.removeItem('krikbuzz-token');
      localStorage.removeItem('krikbuzz-user');
    });
  }, []);
  useEffect(() => {
    const onExpired = () => { setUser(null); setProfileOpen(false); setAuthMode('login'); setAuthOpen(true); setNotice('Your session expired. Sign in again to continue.'); };
    window.addEventListener('krikbuzz:auth-expired', onExpired);
    return () => window.removeEventListener('krikbuzz:auth-expired', onExpired);
  }, []);
  useEffect(() => {
    let stopped = false; let failures = 0; let activeController;
    const loadSnapshot = async () => {
      if (stopped || snapshotBusyRef.current) return;
      snapshotBusyRef.current = true;
      activeController = new AbortController();
      try {
        const value = await api('/api/matches/demo', { signal: activeController.signal, skipAuth: true });
        if (!stopped && (!scoreRef.current || value.seq >= scoreRef.current.seq)) { scoreRef.current = value; setScore(value); lastSeqRef.current = Math.max(lastSeqRef.current, value.seq || 0); localStorage.setItem(SCORE_CACHE_KEY, JSON.stringify(value)); localStorage.setItem(SEQUENCE_KEY, String(lastSeqRef.current)); setScoreStale(false); setScoreError(''); failures = 0; }
        clearTimeout(snapshotRetryRef.current);
      } catch {
        if (!stopped) {
          failures += 1; setScoreStale(true); setScoreError('Match data is temporarily unavailable. Showing the last saved score while reconnecting.');
          const delay = Math.min(15_000, 1_000 * (2 ** Math.min(failures - 1, 4)));
          snapshotRetryRef.current = setTimeout(loadSnapshot, delay);
        }
      } finally { snapshotBusyRef.current = false; }
    };
    void loadSnapshot();
    api('/api/matches/demo/chat').then((value) => { if (!stopped) setChat(value); }).catch(() => {});
    api('/api/matches/demo/leaderboard').then((value) => { if (!stopped) setLeaderboard(value); }).catch(() => {});
    return () => { stopped = true; activeController?.abort(); snapshotBusyRef.current = false; clearTimeout(snapshotRetryRef.current); };
  }, []);
  const currentOverIndex = Math.floor((score?.legalBalls || 0) / 6);
  const activeOverStarted = (score?.currentOver || []).some((ball) => Number(ball.over) === currentOverIndex);
  const computedNextOver = currentOverIndex + (activeOverStarted ? 2 : 1);
  const nextOver = predictionState ? (predictionState.nextEligible?.over ?? null) : computedNextOver;
  useEffect(() => {
    let stopped = false;
    if (!user) { setPredictionState(null); setPick(null); return () => { stopped = true; }; }
    api('/api/matches/demo/predictions').then((value) => { if (!stopped) { setPredictionState(value); setPick(value.currentPrediction ? ['0-5', '6-10', '11+'].indexOf(value.currentPrediction.bucket) : null); } }).catch(() => {});
    return () => { stopped = true; };
  }, [user?.id, score?.cycle, score?.innings, Math.floor((score?.legalBalls || 0) / 6), activeOverStarted]);
  useEffect(() => {
    let socket; let retry; let closed = false; let reconnectAttempts = 0; let connectionGeneration = 0; let messageChain = Promise.resolve();
    const storeScore = (value) => { scoreRef.current = value; setScore(value); localStorage.setItem(SCORE_CACHE_KEY, JSON.stringify(value)); localStorage.setItem(SEQUENCE_KEY, String(lastSeqRef.current)); };
    const applyBall = (ball) => {
      if (!Number.isSafeInteger(ball?.seq) || ball.seq <= lastSeqRef.current) return;
      if (ball.seq !== lastSeqRef.current + 1) throw new Error('Live feed sequence is incomplete.');
      lastSeqRef.current = ball.seq;
      const previous = scoreRef.current;
      if (previous && previous.seq >= ball.seq) { localStorage.setItem(SEQUENCE_KEY, String(lastSeqRef.current)); return; }
      const updated = { ...previous, seq: ball.seq, runs: ball.totalRuns, wickets: ball.totalWickets, ...(ball.score ? { legalBalls: ball.score.legalBalls, extras: ball.score.extras } : {}), lastBalls: [...(previous?.lastBalls || []), ball].slice(-12) };
      storeScore(updated);
    };
    const recoverThrough = async (targetSeq) => {
      while (lastSeqRef.current < targetSeq) {
        const page = await api(`/api/matches/${MATCH_ID}/balls?since=${lastSeqRef.current}&limit=500`, { skipAuth: true });
        if (!page.balls.length) throw new Error('The match history is not available yet.');
        for (const ball of page.balls) {
          if (ball.seq > targetSeq) break;
          if (ball.seq > lastSeqRef.current) applyBall(ball);
        }
      }
    };
    const connect = () => {
      if (closed || !navigator.onLine) return;
      const generation = ++connectionGeneration;
      const wsBase = import.meta.env.VITE_WS_URL || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
      const activeSocket = new WebSocket(`${wsBase.replace(/\/$/, '')}/ws?matchId=${MATCH_ID}&since=${lastSeqRef.current}`);
      socket = activeSocket;
      activeSocket.onopen = () => { if (generation !== connectionGeneration) { activeSocket.close(); return; } reconnectAttempts = 0; setConnected(true); };
      activeSocket.onclose = () => { if (generation !== connectionGeneration) return; setConnected(false); setScoreStale(true); if (!closed && navigator.onLine) { reconnectAttempts += 1; const base = Math.min(15_000, 700 * (2 ** Math.min(reconnectAttempts, 5))); retry = setTimeout(connect, Math.round(base * (0.75 + Math.random() * 0.5))); } };
      activeSocket.onerror = () => { if (generation !== connectionGeneration) return; setConnected(false); setScoreStale(true); };
      activeSocket.onmessage = (event) => {
        if (generation !== connectionGeneration) return;
        messageChain = messageChain.then(async () => {
          if (generation !== connectionGeneration) return;
          const data = JSON.parse(event.data);
          if (data.type === 'ball') {
            const seq = data.seq ?? data.ball?.seq;
            if (!Number.isSafeInteger(seq)) throw new Error('Live feed delivery has an invalid sequence.');
            if (seq > lastSeqRef.current + 1) await recoverThrough(seq - 1);
            if (seq > lastSeqRef.current) applyBall({ ...data.ball, seq });
          }
          if (data.score && (!scoreRef.current || data.score.seq >= scoreRef.current.seq)) {
            lastSeqRef.current = Math.max(lastSeqRef.current, data.score.seq || 0);
            storeScore(data.score); setScoreStale(false); setScoreError(''); clearTimeout(snapshotRetryRef.current);
          }
          if (data.type === 'chat') setChat((old) => old.some((item) => item.id === data.message.id) ? old : [...old.slice(-49), data.message]);
          if (data.type === 'leaderboard' && Array.isArray(data.entries)) setLeaderboard(data.entries);
        }).catch(() => { setScoreStale(true); setScoreError('Recovering missing match updates…'); if (activeSocket.readyState === WebSocket.OPEN) activeSocket.close(1011, 'Sequence recovery required'); });
      };
    };
    const onOffline = () => { connectionGeneration += 1; setNetworkOnline(false); setConnected(false); setScoreStale(true); clearTimeout(retry); socket?.close(); };
    const onOnline = () => { setNetworkOnline(true); setScoreStale(true); clearTimeout(retry); reconnectAttempts = 0; connect(); };
    window.addEventListener('offline', onOffline); window.addEventListener('online', onOnline);
    connect(); return () => { closed = true; connectionGeneration += 1; clearTimeout(retry); clearTimeout(snapshotRetryRef.current); window.removeEventListener('offline', onOffline); window.removeEventListener('online', onOnline); socket?.close(); };
  }, []);
  const overs = score?.overs || '0.0'; const balls = score?.lastBalls || [];
  const displayBalls = useMemo(() => (score?.currentOver?.length ? score.currentOver : balls.slice(-6)).map((b) => b.wicketType || b.isWicket ? 'W' : b.type === 'WIDE' || b.extraType === 'wide' ? `${b.totalRuns ?? b.runs}Wd` : b.type === 'NO_BALL' || b.extraType === 'no-ball' ? `${b.totalRuns ?? b.runs}Nb` : b.byeRuns ? `${b.totalRuns ?? b.runs}B` : b.legByeRuns ? `${b.totalRuns ?? b.runs}Lb` : (b.totalRuns ?? b.runs) === 0 ? '·' : (b.totalRuns ?? b.runs)), [balls, score?.currentOver]);
  const run = async (task) => { if (!user) { setAuthOpen(true); setNotice(''); return; } setBusy(true); setNotice(''); try { await task(); } catch (err) { setNotice(err.message); } finally { setBusy(false); } };
  const sign = async (e) => { e.preventDefault(); const form = new FormData(e.currentTarget); setBusy(true); setNotice(''); try { const data = await api(`/api/auth/${authMode === 'signup' ? 'signup' : 'login'}`, { method: 'POST', skipAuth: true, body: JSON.stringify({ name: form.get('name'), email: form.get('email'), password: form.get('password') }) }); localStorage.setItem('krikbuzz-token', data.token); localStorage.setItem('krikbuzz-user', JSON.stringify(data.user)); setUser(data.user); setAuthOpen(false); setProfileOpen(false); } catch (err) { setNotice(err.message); } finally { setBusy(false); } };
  const logout = async () => { setBusy(true); try { await api('/api/auth/logout', { method: 'POST' }); } catch {} finally { localStorage.removeItem('krikbuzz-token'); localStorage.removeItem('krikbuzz-user'); setUser(null); setProfileOpen(false); setBusy(false); } };
  const sendMessage = (e) => { e.preventDefault(); if (!message.trim()) return; run(async () => { const sent = await api('/api/matches/demo/chat', { method: 'POST', body: JSON.stringify({ message }) }); setChat((old) => old.some((item) => item.id === sent.id) ? old : [...old.slice(-49), sent]); setMessage(''); }); };
  const ask = (e) => { e.preventDefault(); if (!question.trim()) return; run(async () => { const result = await api('/api/matches/demo/ask', { method: 'POST', body: JSON.stringify({ question }) }); setAnswer(result.answer); }); };
  const predict = (value) => run(async () => {
    const innings = predictionState?.nextEligible?.innings ?? score?.innings ?? 1;
    const result = await api('/api/matches/demo/predictions', { method: 'POST', body: JSON.stringify({ innings, over: nextOver, bucket: value }) });
    setPick(['0-5', '6-10', '11+'].indexOf(result.bucket));
    setNotice(`Prediction locked for over ${result.over}.`);
    const [status, entries] = await Promise.all([api('/api/matches/demo/predictions'), api('/api/matches/demo/leaderboard')]);
    setPredictionState(status); setLeaderboard(entries);
  });
  const labels = ['0–5', '6–10', '11+']; const bucketValues = ['0-5', '6-10', '11+'];
  const cardPrediction = predictionState?.currentPrediction?.over === nextOver ? predictionState.currentPrediction : null;
  const selectedBucket = cardPrediction ? bucketValues.indexOf(cardPrediction.bucket) : pick;
  const personal = predictionState?.personal;
  return <div className="app-shell">
    <header className="topbar"><a className="brand" href="#top"><span className="brand-mark">K</span><span>krikbuzz<span className="brand-live">LIVE</span></span></a><nav className="main-nav"><a className="nav-active" href="#match">Matches</a><a href="#predictions">Predictions</a><a href="#fans">Community</a></nav><div className="top-actions"><span className={`connection ${connected ? '' : 'offline'}`}><i />{connected ? 'LIVE' : networkOnline ? 'RECONNECTING' : 'OFFLINE'}</span>{user ? <div className="profile-wrap"><button className="profile" aria-haspopup="menu" aria-expanded={profileOpen} onClick={() => setProfileOpen((open) => !open)}><span className="avatar">{initials(user.name)}</span><span>{user.name}<small>{user.role === 'admin' ? 'Administrator' : 'Fan account'}</small></span></button>{profileOpen && <div className="profile-menu" role="menu"><div className="profile-menu-name">{user.email}</div><button role="menuitem" onClick={logout} disabled={busy}>Sign out</button></div>}</div> : <button className="sign-in" onClick={() => { setAuthOpen(true); setAuthMode('login'); setNotice(''); }}>Sign in <span>↗</span></button>}<button aria-label="Toggle color theme" className="theme">☼</button></div></header>
    <main id="top"><div className="page-heading"><div><div className="eyebrow"><span className="pulse" /> MATCH CENTER <span className="slash">/</span> T20 INTERNATIONAL</div><h1>India <span>vs</span> Australia</h1><p>2nd T20I · Greenfield International Stadium, Thiruvananthapuram</p></div><button className="share" onClick={() => navigator.clipboard?.writeText(location.href)}>↗ <span>Share match</span></button></div>
      <section className="hero-grid" id="match"><article className="score-card"><div className="card-top"><span className="live-pill"><i /> LIVE NOW</span><span className="innings">{score?.innings === 2 ? "2ND INNINGS" : "1ST INNINGS"} <b>·</b> {score?.battingTeam === 'australia' ? 'AUSTRALIA BATTING' : 'INDIA BATTING'}</span></div><div className="score-layout"><div className="team-side"><div className="flag india">🇮🇳</div><b>IND</b><small>India</small></div><div className="score-center"><div className="score-number">{score ? `${score.runs}/${score.wickets}` : '—/—'}</div><div className="overs">{overs} <span>overs</span><em>·</em> RR <strong>{score?.runRate || '0.00'}</strong></div><div className="score-divider"><i /><span>LIVE SCORE</span><i /></div></div><div className="team-side right"><div className="flag aus">🇦🇺</div><b>AUS</b><small>Australia</small></div></div><div className="batting-row">{(score?.batters || []).map((player, index) => <div className="batter" key={player.name}><span className="bat-icon">{player.onStrike ? '◉' : '○'}</span><span className="batter-name">{player.name}{player.onStrike && <small>ON STRIKE</small>}</span><b>{player.runs} <small>({player.balls})</small></b></div>)}</div><div className="over-strip"><span className="over-label">THIS OVER</span><div className="ball-list">{displayBalls.slice(-6).map((ball, i) => <span className={`ball-chip ${ball === 4 || ball === 6 ? 'boundary' : ''} ${ball === 'W' ? 'wicket' : ''}`} key={`${score?.seq}-${i}`}>{ball}</span>)}</div><span className="over-total">{score?.overRuns || 0} <small>RUNS</small></span></div><div className="card-foot"><span>SIMULATED MATCH · CYCLE {score?.cycle || '—'}</span><span>{score?.matchPhase || 'POWERPLAY'} · TARGET {score?.target ?? '—'}</span></div></article>
        <aside className="side-column"><article className="commentary-card"><div className="section-kicker"><span className="mic">◖</span> THE BUZZ <span className="ai-label">AI COMMENTARY</span></div><div className="commentary-main"><div className="commentary-ball">{score?.commentary?.at(-1)?.ball || overs}</div><div><h3>{score?.commentary?.at(-1)?.text || 'The opening delivery is coming up.'}</h3><p>Live ball-by-ball · just now</p></div></div><div className="commentary-quote">“One ball can turn the whole story.”</div></article><article className="quick-stats"><div className="section-kicker">MATCH MOMENTUM <span className="dots">•••</span></div><div className="momentum"><div className="momentum-head"><span>INDIA</span><b>RUNS / OVER</b><span>AUS</span></div><div className="momentum-bars">{[29, 48, 36, 68, 52, 82, 44, 63, 35, 74, 56, 39].map((n, i) => <i key={i} style={{ height: `${n}%` }} className={i > 8 ? 'bar-hot' : ''} />)}</div><div className="momentum-foot"><span>1st over</span><span>Current over</span></div></div></article><article className="venue-card"><div className="venue-icon">⌖</div><div><b>Greenfield Stadium</b><span>Thiruvananthapuram, India</span></div><span className="weather">☀ 29°</span></article></aside></section>
      {scoreStale && <div className="score-stale" role="status" aria-live="polite"><b>{score ? 'Showing last saved match data' : 'Waiting for match data'}</b><span>{scoreError || 'Reconnecting to the live score feed…'}</span></div>}
      <section className="panel engine-scorecard" aria-label="Live cricket scorecard"><div className="panel-head"><div><div className="section-kicker">LIVE CRICKET FIGURES · SIMULATED MATCH</div><h2>Scorecard</h2></div><span className="over-badge">{score?.matchPhase || 'POWERPLAY'}</span></div><div className="engine-summary"><span>Target <b>{score?.target ?? '—'}</b></span><span>Need <b>{score?.runsRequired ?? '—'}</b></span><span>Balls left <b>{score?.ballsRemaining ?? 120}</b></span><span>RRR <b>{score?.requiredRunRate ?? '—'}</b></span><span>Extras <b>{score?.extras?.total ?? '—'}</b></span><span>Bowling <b>{score?.currentBowler || '—'}</b></span><span>Previous over <b>{score?.previousOverRuns ?? 0}</b></span></div>{score?.matchResult?.result && <p className="engine-result">Previous cycle: {score.matchResult.winnerTeamId ? `${score.matchResult.winnerTeamId} won` : 'Match tied'}{score.matchResult.margin != null ? ` by ${score.matchResult.margin} ${score.matchResult.result === 'WON_BY_RUNS' ? 'runs' : 'wickets'}` : ''}.</p>}<div className="engine-tables"><div><h3>Batting</h3><div className="engine-table-head"><span>Batter</span><span>R (B)</span><span>SR</span></div>{score?.scorecard?.batting?.filter((p) => p.status !== 'yet to bat').map((p) => <div className="engine-table-row" key={p.id}><span>{p.name}{p.id === score.strikerId ? ' *' : ''}<small>{p.status}</small></span><span>{p.runs} ({p.balls})</span><span>{Number(p.strikeRate).toFixed(1)}</span></div>) || <p className="panel-sub">Detailed player figures will appear with the next scored delivery.</p>}</div><div><h3>Bowling</h3><div className="engine-table-head"><span>Bowler</span><span>O · R · W</span><span>Econ</span></div>{score?.scorecard?.bowling?.filter((p) => p.legalBalls > 0 || p.wides > 0 || p.noBalls > 0).map((p) => <div className="engine-table-row" key={p.id}><span>{p.name}</span><span>{p.overs} · {p.runsConceded} · {p.wickets}</span><span>{Number(p.economy).toFixed(1)}</span></div>) || <p className="panel-sub">No bowling figures recorded yet.</p>}</div></div><div className="engine-fow"><b>Fall of wickets</b><span>{score?.fallOfWickets?.length ? score.fallOfWickets.map((w) => `${w.score}/${w.wicket} (${Math.floor(w.legalBalls / 6)}.${w.legalBalls % 6})`).join(' · ') : '—'}</span></div></section>
      <div className="content-grid"><section className="panel prediction-panel" id="predictions"><div className="panel-head"><div><div className="section-kicker">YOUR CALL</div><h2>Predict the next over</h2></div><span className="over-badge">{nextOver == null ? 'INNINGS COMPLETE' : `OVER ${String(nextOver).padStart(2, '0')}`}</span></div><p className="panel-sub">{nextOver == null ? 'Predictions reopen when the next innings begins.' : `How many runs will ${score?.battingTeam === 'australia' ? 'Australia' : 'India'} score in over ${nextOver}?`}</p><div className="predict-options">{labels.map((label, index) => <button type="button" className={`predict-option ${selectedBucket === index ? 'selected' : ''}`} disabled={busy || nextOver == null || Boolean(cardPrediction)} aria-pressed={selectedBucket === index} onClick={() => predict(bucketValues[index])} key={label}><span className="predict-range">{label}</span><span>runs</span><i>{selectedBucket === index ? '✓' : '↗'}</i></button>)}</div><div className="prediction-foot"><span>🔒 &nbsp;Locks at the first delivery, including extras</span><span>10 pts correct · 3 adjacent</span></div>{!user && <div className="prediction-signin">Sign in to submit a prediction.</div>}{cardPrediction && <div className="prediction-state" role="status">Your {cardPrediction.bucket} pick is locked for over {cardPrediction.over}.</div>}{predictionState?.activePrediction && <div className="prediction-state" role="status">Over {predictionState.activePrediction.over} is underway · {predictionState.activePrediction.bucket} · {predictionState.activePrediction.settlementStatus === 'SETTLED' ? `${predictionState.activePrediction.awardedPoints} points` : 'awaiting result'}.</div>}{notice && <div className="notice" role="status" aria-live="polite">{notice}</div>}{user && <div className="prediction-history"><div className="history-heading">YOUR RECENT PREDICTIONS</div>{predictionState?.history?.length ? predictionState.history.slice(0, 4).map((item) => <div className="prediction-history-row" key={item.id}><span>Cycle {item.cycle} · Innings {item.innings} · Over {item.overNumber}</span><b>{item.bucket}</b><strong>{item.settlementStatus === 'SETTLED' ? `${item.awardedPoints} pts` : 'Pending'}</strong>{item.actualRuns != null && <small>{item.actualRuns} runs</small>}</div>) : <div className="prediction-history-empty">Your settled calls and points will appear here.</div>}</div>}</section>
        <section className="panel leaderboard-panel"><div className="panel-head"><div><div className="section-kicker">THE CROWD KNOWS</div><h2>Live leaderboard <span className="trophy">♕</span></h2></div><span className="live-pill"><i /> LIVE</span></div>{leaderboard.length ? <><div className="podium">{leaderboard.slice(0, 3).map((entry, index) => <div className={`podium-place podium-${index + 1}`} key={entry.userId || entry.name}><span className="podium-medal">{index === 0 ? '♛' : index === 1 ? '②' : '③'}</span><span className="leader-avatar">{initials(entry.name)}</span><b>{entry.name}</b><strong>{entry.points}<small> pts</small></strong><small>{entry.accuracy}% accuracy</small></div>)}</div><div className="leader-list">{leaderboard.slice(3, 10).map((entry) => <div className="leader" key={entry.userId || entry.name}><span className="rank">{String(entry.rank).padStart(2, '0')}</span><span className="leader-avatar">{initials(entry.name)}</span><b>{entry.name}</b><span className="points">{entry.points}<small> pts</small></span></div>)}</div></> : <div className="leader-empty"><span>✦</span><b>First prediction. First points.</b><small>Make your call to climb the leaderboard.</small></div>}{user && <div className="personal-leaderboard"><div><small>YOUR RANK</small><b>{personal?.rank ? `#${personal.rank}` : '—'}</b></div><div><small>POINTS</small><b>{personal?.points ?? 0}</b></div><div><small>ACCURACY</small><b>{personal?.accuracy ?? 0}%</b></div></div>}<div className="leaderboard-link"><span>Settled predictions · correct 10 · adjacent 3</span><span>↗</span></div></section></div>
      <section className="lower-grid" id="fans"><article className="panel chat-panel"><div className="panel-head"><div><div className="section-kicker">FROM THE STANDS <span className="fan-count">● {chat.length + 128} here</span></div><h2>Fan chat <span className="spark">✳</span></h2></div><button className="more-btn">···</button></div><div className="chat-feed">{chat.slice(-5).length ? chat.slice(-5).map((item, i) => <div className="chat-message" key={item.id || i}><span className={`chat-avatar avatar-${i % 4}`}>{initials(item.name)}</span><div><b>{item.name} <small>{new Date(item.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small></b><p>{item.message}</p></div></div>) : <div className="chat-empty">The stands are warming up. Say hello to the fans.</div>}</div><form className="chat-compose" onSubmit={sendMessage}><input value={message} onChange={(e) => setMessage(e.target.value)} placeholder={user ? 'Add your voice to the stands…' : 'Sign in to join the conversation'} onFocus={() => !user && setAuthOpen(true)} maxLength={240} /><button disabled={!user || !message.trim()}>Send <span>↗</span></button></form><div className="chat-note">✦ &nbsp;Keep it kind. Every fan makes the atmosphere.</div></article>
        <article className="panel ask-panel"><div className="ask-orb">✳</div><div className="section-kicker">MATCHDAY ASSISTANT <span className="ai-label">AI POWERED</span></div><h2>Ask the match.</h2><p className="panel-sub">Stats, players, the moment. Get an answer grounded in this game.</p><div className="suggestions"><button onClick={() => setQuestion('Who is the top scorer?')}>Who’s leading the score? <span>↗</span></button><button onClick={() => setQuestion('What is the current run rate?')}>What’s the run rate? <span>↗</span></button></div>{answer && <div className="answer-box"><span>✳</span>{answer}</div>}<form className="ask-form" onSubmit={ask}><input value={question} onChange={(e) => setQuestion(e.target.value)} onFocus={() => !user && setAuthOpen(true)} placeholder="Ask anything about this match…" /><button aria-label="Ask question" disabled={busy}>↗</button></form><div className="grounded-note"><span>◉</span> Answers use live match data</div></article></section>
      <footer className="footer"><span className="brand footer-brand"><span className="brand-mark">K</span><span>krikbuzz<span className="brand-live">LIVE</span></span></span><span>MADE FOR THE MOMENT <b>·</b> BUILT FOR EVERY FAN</span><span>© 2025 KRIKBUZZ</span></footer>
    </main>
    {authOpen && <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setAuthOpen(false)}><form className="auth-modal" onSubmit={sign} aria-busy={busy}><button type="button" className="modal-close" aria-label="Close sign in" onClick={() => setAuthOpen(false)}>×</button><span className="brand-mark">K</span><div className="section-kicker">WELCOME TO THE STANDS</div><h2>{authMode === 'login' ? 'Good to have you back.' : 'Join the match.'}</h2><p>Sign in to predict, chat, and ask about the game.</p>{authMode === 'signup' && <label htmlFor="auth-name">Your name<input id="auth-name" name="name" autoComplete="name" maxLength="40" required placeholder="How fans know you" /></label>}<label htmlFor="auth-email">Email address<input id="auth-email" name="email" type="email" autoComplete="email" maxLength="320" required placeholder="you@example.com" /></label><label htmlFor="auth-password">Password<div className="password-control"><input id="auth-password" name="password" type={showPassword ? 'text' : 'password'} autoComplete={authMode === 'login' ? 'current-password' : 'new-password'} required minLength={authMode === 'signup' ? 12 : 1} maxLength="72" placeholder={authMode === 'signup' ? 'At least 12 characters' : 'Your password'} /><button type="button" aria-label={showPassword ? 'Hide password' : 'Show password'} aria-pressed={showPassword} onClick={() => setShowPassword((visible) => !visible)}>{showPassword ? 'Hide' : 'Show'}</button></div></label>{authMode === 'signup' && <small className="password-hint">Use at least 12 characters. Passwords are never returned by the API.</small>}{notice && <div className="notice auth-error" role="alert" aria-live="assertive">{notice}</div>}<button className="primary-button" disabled={busy}>{busy ? (authMode === 'login' ? 'Signing in…' : 'Creating account…') : authMode === 'login' ? 'Sign in ↗' : 'Create account ↗'}</button><div className="auth-switch">{authMode === 'login' ? 'New to Krikbuzz?' : 'Already in the stands?'} <button type="button" onClick={() => { setAuthMode(authMode === 'login' ? 'signup' : 'login'); setShowPassword(false); setNotice(''); }}>{authMode === 'login' ? 'Create an account' : 'Sign in'}</button></div></form></div>}
  </div>;
}

createRoot(document.getElementById('root')).render(<App />);
