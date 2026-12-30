/* The room. One Durable Object holds the live game for both players.
 *
 * State lives in memory only. Nothing is written to storage, so when both
 * tabs close and the object is evicted the game is gone. That is deliberate:
 * these games are meant to be played, not kept.
 *
 * Two ideas worth knowing before reading on:
 *
 *   cid     identifies a TAB, not a person. Live typing has to update your
 *           other devices too, so "did I send this?" is a question about the
 *           connection, never about the name.
 *
 *   starter who goes first in each game. Chosen before a round, enforced
 *           during it, and flipped to the other person when the round ends.
 *
 * Secrets inside a game (which statement is the lie, the hidden number) are
 * stripped per recipient in stateFor(), so a player cannot read the answer
 * out of their own websocket traffic.
 */

const EMPTY_BOARD = () => Array(9).fill(null);

// Races
const BOTTLE_TAPS = 45;   // taps to fill it
const HANOI_DISCS = 4;    // 15 moves if you play it perfectly
const DOT_GRID = 16;      // 4 x 4
const DOT_COUNT = 12;     // how many of them light up

const PHRASES = [
  "the kettle is on and the cat is asleep",
  "we never agree on the thermostat",
  "two spoons, one bowl, no complaints",
  "you left the window open again",
  "whoever loses makes the tea",
  "I was right about the parking space",
  "there is sand in the car from August",
  "the good scissors are in the drawer",
  "nobody touch my half of the cake",
  "it is your turn to pick the film",
];

const DECKS = {
  romance: [
    "What first made you think this was going somewhere?",
    "What do I do that you find attractive and have never told me?",
    "What is a moment with me you keep going back to?",
    "What do you miss about me when I'm not there?",
    "What song makes you think of me?",
    "What would a perfect evening with me look like, start to finish?",
    "What is the most romantic thing anyone has done for you?",
    "When do you feel closest to me?",
  ],
  friendship: [
    "What do you tell your friends about me?",
    "What do you need from a friend that you find hard to ask for?",
    "Who would you call first with good news?",
    "What friendship do you wish you had kept?",
    "What do you think I'm like with my friends?",
    "What makes you decide you trust someone?",
    "When did a friend last surprise you?",
    "Who knows you best apart from me?",
  ],
  future: [
    "Where do you want to be living in five years?",
    "What is something you want us to have done by this time next year?",
    "What does an ordinary good Tuesday look like for us in ten years?",
    "What are you saving for that you haven't mentioned?",
    "What do you want our home to feel like?",
    "What is a trip you want to take with me?",
    "What do you want to be better at by the end of the year?",
    "What would make you say this next year was a good one?",
  ],
  playful: [
    "What is the pettiest thing I do?",
    "What would you steal from my wardrobe?",
    "What is the worst thing I cook?",
    "If we swapped lives for a day, what would you do first?",
    "What nickname for me have you never said out loud?",
    "What would you bet I couldn't do?",
    "What is my most annoying habit, honestly?",
    "What would your dating profile say about me?",
  ],
  deep: [
    "What do you worry about that you keep to yourself?",
    "What is a part of yourself you're still working on?",
    "When did you last feel properly understood?",
    "What is something you have changed your mind about since we met?",
    "What would you do if you weren't afraid of it going wrong?",
    "What do you want me to be gentler about?",
    "What is the kindest thing anyone has done for you?",
    "What did you need as a child that you didn't get?",
  ],
};
const THEMES = ["mixed", "romance", "friendship", "future", "playful", "deep"];
// Charades. Things you can describe out loud without saying the words, which
// is why these are little scenes rather than one-word nouns.
const CHARADE_DECKS = {
  everyday: [
    "making a cup of tea", "ironing a shirt", "doing the washing up",
    "hanging out the laundry", "changing a lightbulb", "unblocking a sink",
    "taking out the bins", "folding a fitted sheet", "defrosting the freezer",
    "putting together flat-pack furniture",
  ],
  outandabout: [
    "missing the last bus", "queuing at the airport", "haggling in a market",
    "getting caught in the rain", "parallel parking", "losing your keys",
    "being stuck in a lift", "asking a stranger for directions",
    "a power cut in the evening", "a first date going badly",
  ],
  ustwo: [
    "a long phone call before bed", "planning a trip neither of you books",
    "arguing about what to watch", "sharing one umbrella",
    "cooking together in a small kitchen", "falling asleep on a video call",
    "taking far too many photos", "waiting at arrivals",
    "writing a card at the last minute", "splitting the last slice",
  ],
  animals: [
    "a cat knocking something off a table", "a dog chasing its tail",
    "a penguin on ice", "a snake in the grass", "a monkey stealing fruit",
    "an elephant having a bath", "a frog catching a fly",
    "a horse refusing a jump", "a chicken crossing the road",
    "a bear waking up from winter",
  ],
  jobs: [
    "a traffic warden", "a dentist", "a magician whose trick fails",
    "a referee", "a hairdresser", "a chef in a rush", "a librarian",
    "a lifeguard", "a tour guide", "a plumber under a sink",
  ],
};
const CHARADE_THEMES = ["mixed", "everyday", "outandabout", "ustwo", "animals", "jobs"];
const charadeDeckFor = theme =>
  theme === "mixed"
    ? Object.values(CHARADE_DECKS).flat()
    : (CHARADE_DECKS[theme] || CHARADE_DECKS.everyday);

const CHARADE_LIMITS = [30, 60, 120, 180];
const CHARADE_MAX_OWN = 20;

const deckFor = theme =>
  theme === "mixed" ? Object.values(DECKS).flat() : (DECKS[theme] || DECKS.romance);
const LINES = [
  [0,1,2],[3,4,5],[6,7,8],
  [0,3,6],[1,4,7],[2,5,8],
  [0,4,8],[2,4,6],
];

function freshGames() {
  return {
    wheel: { question: "", by: null, result: null, startedAt: 0, duration: 0, spinner: null },
    ttt: { board: EMPTY_BOARD(), marks: {}, turn: null, first: null, winner: null, line: null, draw: false },
    truths: { writer: null, statements: null, lieIndex: null, picked: null, revealed: false, lastResult: null },
    guess: { setter: null, min: 1, max: 100, secret: null, log: [], over: false, winner: null, reason: "", typing: null },
    race: null,   // built by setupRace, because each task needs its own puzzle
    truth: {
      phase: "setup",
      mode: "auto",            // auto deck, or ones you write yourselves
      theme: "mixed",
      limit: 180,
      draft: ["", "", ""],     // your own questions, typed together
      draftBy: null,           // which tab touched which line, for live typing
      startAt: 0, questions: [], answers: {}, locked: {},
    },
    charade: {
      phase: "setup",          // setup | ready | live | over
      mode: "auto",            // our deck, or phrases you write yourselves
      theme: "mixed",
      limit: 60,               // seconds on the clock, per turn
      draft: ["", "", ""],     // your own phrases, typed together
      draftBy: null,           // which tab touched which line, for live typing
      teller: null,            // whose turn it is to describe
      startAt: 0, endsAt: 0,
      phrase: "",              // never leaves the server for anyone but the teller
      pool: [],                // what's left to deal, also kept back
      got: {}, missed: {}, skipped: {},
      lastRound: null,         // how the turn just gone ended, shown to both
      turns: 0,
    },
  };
}

// Match the cookie in index.js. A tab that has sat untouched this long is
// dropped, so a socket opened before the session expired can't outlive it.
const IDLE_MS = 15 * 60_000;

// Mid-round you get longer, because thinking about your next move looks
// exactly like having left the room. It is a longer leash, not no leash: an
// abandoned half-finished game still lets go eventually.
const BUSY_IDLE_MS = 60 * 60_000;

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sockets = new Map();   // ws -> { name, cid }
    this.active = null;         // which game is on the table
    this.games = freshGames();
    this.starters = { ttt: null, truths: null, guess: null, charade: null };
  }

  // Both of them, always, whether or not they are currently connected.
  // The wheel should still show two names when one of you is offline.
  roster() {
    return [this.env.ADMIN_NAME || "Admin", this.env.PARTNER_NAME || "Partner"];
  }

  async fetch(request) {
    const url = new URL(request.url);
    const name = url.searchParams.get("name");
    if (!name) return new Response("no name", { status: 400 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    this.sockets.set(server, { name, cid: null, seen: Date.now() });

    server.addEventListener("message", ev => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      try { this.onMessage(server, name, msg); } catch (err) {
        server.send(JSON.stringify({ type: "error", error: String(err.message || err) }));
      }
    });

    const drop = () => { this.sockets.delete(server); this.broadcast(); };
    server.addEventListener("close", drop);
    server.addEventListener("error", drop);

    this.broadcast();
    return new Response(null, { status: 101, webSocket: client });
  }

  /* ---------- plumbing ---------- */

  sweepIdle() {
    const cutoff = Date.now() - (this.roundLive() ? BUSY_IDLE_MS : IDLE_MS);
    let dropped = false;
    for (const [ws, info] of this.sockets) {
      if (info.seen > cutoff) continue;
      this.sockets.delete(ws);
      dropped = true;
      // 4001 tells the page this was the idle timeout, not a dropped
      // connection, so it signs out instead of reconnecting forever.
      try { ws.close(4001, "idle"); } catch {}
    }
    if (dropped) this.broadcast();
  }

  who() {
    return [...new Set([...this.sockets.values()].map(s => s.name))];
  }

  other(name) {
    return this.roster().find(n => n !== name) || null;
  }

  static pick(list) {
    const bits = new Uint32Array(1);
    crypto.getRandomValues(bits);
    return list[bits[0] % list.length];
  }

  // First time a game is opened nobody has chosen, so toss for it.
  ensureStarter(game) {
    if (!this.starters[game]) this.starters[game] = Room.pick(this.roster());
    return this.starters[game];
  }

  // A random order of DOT_COUNT cells out of the grid.
  static dotSeq() {
    const cells = Array.from({ length: DOT_GRID }, (_, i) => i);
    for (let i = cells.length - 1; i > 0; i--) {
      const bits = new Uint32Array(1);
      crypto.getRandomValues(bits);
      const j = bits[0] % (i + 1);
      [cells[i], cells[j]] = [cells[j], cells[i]];
    }
    return cells.slice(0, DOT_COUNT);
  }

  static shuffled(list) {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
      const bits = new Uint32Array(1);
      crypto.getRandomValues(bits);
      const j = bits[0] % (i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  // Called when a round finishes, so the next one starts with the other person.
  flip(game) {
    if (this.starters[game]) this.starters[game] = this.other(this.starters[game]);
  }

  // Something is actually being played right now. Opening a menu doesn't
  // count; a board with moves on it, a clock running, a race under way does.
  roundLive() {
    const g = this.games;
    if (this.inProgress("ttt")) return true;
    if (this.inProgress("truths")) return true;
    if (this.inProgress("guess")) return true;
    if (g.race && g.race.startAt && !g.race.winner) return true;
    if (g.truth.phase === "writing") return true;
    // Ready counts too: somebody is sitting there about to press start.
    if (g.charade.phase === "live" || g.charade.phase === "ready") return true;
    return false;
  }

  // True once a round is under way and the starter can no longer be changed.
  inProgress(game) {
    const g = this.games;
    if (game === "ttt") return g.ttt.board.some(Boolean) && !g.ttt.winner && !g.ttt.draw;
    if (game === "truths") return !!g.truths.statements && !g.truths.revealed;
    if (game === "guess") return g.guess.secret !== null && !g.guess.over;
    if (game === "charade") return g.charade.phase !== "setup";
    return false;
  }

  /* ---------- charades ---------- */

  // Takes the next phrase off the pile. Running dry is how a game ends, so
  // there is always a tally at the finish rather than an endless loop.
  dealPhrase() {
    const c = this.games.charade;
    if (!c.pool.length) {
      c.phrase = "";
      this.endCharade();
      return false;
    }
    c.phrase = c.pool.shift();
    return true;
  }

  endCharade() {
    const c = this.games.charade;
    c.phase = "over";
    c.phrase = "";
    c.startAt = 0;
    c.endsAt = 0;
    // Next game opens with whoever didn't open this one.
    this.flip("charade");
  }

  // The turn is over either way. Record it, hand over, and wait for the next
  // person to press start themselves.
  passCharade(how) {
    const c = this.games.charade;
    const bucket = how === "got" ? c.got : c.missed;
    if (!bucket[c.teller]) bucket[c.teller] = [];
    bucket[c.teller].push(c.phrase);
    c.lastRound = { how, by: c.teller, phrase: c.phrase };
    c.turns++;
    c.phrase = "";
    c.startAt = 0;
    c.endsAt = 0;
    c.teller = this.other(c.teller);
    c.phase = "ready";
    if (!c.pool.length) this.endCharade();
  }

  stateFor(name, cid) {
    const g = this.games;
    return {
      type: "state",
      you: name,
      players: this.who(),      // who is online right now
      roster: this.roster(),    // both of you, always
      active: this.active,
      // Tells the page to hold the idle clock: a round is being played.
      busy: this.roundLive(),
      starters: this.starters,
      locked: {                 // can the starter still be changed?
        ttt: this.inProgress("ttt"),
        truths: this.inProgress("truths"),
        guess: this.inProgress("guess"),
        charade: this.inProgress("charade"),
      },
      wheel: g.wheel,
      charade: {
        phase: g.charade.phase, mode: g.charade.mode, theme: g.charade.theme,
        limit: g.charade.limit, draft: g.charade.draft, draftBy: g.charade.draftBy,
        teller: g.charade.teller, startAt: g.charade.startAt, endsAt: g.charade.endsAt,
        turns: g.charade.turns, lastRound: g.charade.lastRound,
        got: g.charade.got, missed: g.charade.missed, skipped: g.charade.skipped,
        // The whole point of the game. Only whoever is describing it gets the
        // phrase; the guesser's page is never sent it, so there is nothing to
        // find by poking around. The rest of the pile stays here too.
        phrase: g.charade.teller === name ? g.charade.phrase : "",
        left: g.charade.pool.length,
      },
      ttt: g.ttt,
      truths: {
        writer: g.truths.writer,
        // The other player sees the statements but never which one is the lie.
        statements: g.truths.statements,
        picked: g.truths.picked,
        revealed: g.truths.revealed,
        lieIndex: g.truths.revealed || g.truths.writer === name ? g.truths.lieIndex : null,
        lastResult: g.truths.lastResult,
      },
      guess: {
        setter: g.guess.setter,
        min: g.guess.min,
        max: g.guess.max,
        hasSecret: g.guess.secret !== null,
        // Only the setter ever sees the number, and only before it is over.
        secret: g.guess.setter === name || g.guess.over ? g.guess.secret : null,
        log: g.guess.log,
        over: g.guess.over,
        winner: g.guess.winner,
        reason: g.guess.reason,
        // Only show drafts from other tabs. Yours is already in your box.
        typing: g.guess.typing && g.guess.typing.cid !== cid ? g.guess.typing : null,
      },
      race: g.race && {
        ...g.race,
        // Worked out here so both screens draw identical bars.
        progress: Object.fromEntries(this.roster().map(p => [p, Room.raceProgress(g.race, p)])),
      },
      truth: {
        phase: g.truth.phase,
        mode: g.truth.mode,
        theme: g.truth.theme,
        draft: g.truth.draft,
        draftBy: g.truth.draftBy,
        limit: g.truth.limit,
        startAt: g.truth.startAt,
        questions: g.truth.questions,
        locked: g.truth.locked,
        // Your own answers always. Theirs only once you have both finished.
        answers: g.truth.phase === "done" ? g.truth.answers : { [name]: g.truth.answers[name] || [] },
        // So you can see they are working without seeing what they wrote.
        filled: Object.fromEntries(this.roster().map(p =>
          [p, (g.truth.answers[p] || []).filter(x => x && x.trim()).length])),
      },
    };
  }

  broadcast() {
    for (const [ws, info] of this.sockets) {
      try { ws.send(JSON.stringify(this.stateFor(info.name, info.cid))); } catch {}
    }
  }

  send(type, data) {
    for (const [ws] of this.sockets) {
      try { ws.send(JSON.stringify({ type, ...data })); } catch {}
    }
  }

  /* ---------- races ---------- */

  // Every race works the same way. Same puzzle for both of you, both start
  // on the same countdown, first one finished wins. The task only changes
  // what you are doing with your hands.
  setupRace(task) {
    const t = ["bottle", "hanoi", "dots", "typing"].includes(task) ? task : "bottle";
    const r = {
      task: t,
      ready: {}, startAt: 0,
      target: BOTTLE_TAPS, discs: HANOI_DISCS,
      phrase: t === "typing" ? Room.pick(PHRASES) : "",
      seq: t === "dots" ? Room.dotSeq() : [],
      taps: {}, typed: {}, at: {}, pegs: {}, moves: {}, slips: {},
      finished: [], winner: null,
    };
    for (const p of this.roster()) {
      r.taps[p] = 0; r.typed[p] = ""; r.at[p] = 0; r.moves[p] = 0; r.slips[p] = 0;
      // All discs start stacked on the left peg, biggest at the bottom.
      r.pegs[p] = [Array.from({ length: HANOI_DISCS }, (_, i) => HANOI_DISCS - i), [], []];
    }
    this.games.race = r;
  }

  static prefixLen(a, b) {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return i;
  }

  // 0 to 1, so the client just draws a bar and does no sums.
  static raceProgress(r, name) {
    if (r.task === "bottle") return Math.min(1, (r.taps[name] || 0) / r.target);
    if (r.task === "dots") return r.seq.length ? (r.at[name] || 0) / r.seq.length : 0;
    if (r.task === "hanoi") return (r.pegs[name]?.[2].length || 0) / r.discs;
    if (r.task === "typing") {
      return r.phrase.length ? Room.prefixLen(r.typed[name] || "", r.phrase) / r.phrase.length : 0;
    }
    return 0;
  }

  // True while you are allowed to touch the thing.
  raceLive(name) {
    const r = this.games.race;
    if (!r || !r.startAt || Date.now() < r.startAt) return false;
    return !r.finished.some(x => x.name === name);
  }

  finishRace(name) {
    const r = this.games.race;
    if (r.finished.some(x => x.name === name)) return;
    r.finished.push({ name, ms: Date.now() - r.startAt });
    if (!r.winner) r.winner = name;
  }

  /* ---------- round setup ---------- */

  startTtt() {
    const first = this.ensureStarter("ttt");
    const second = this.other(first);
    // Whoever goes first plays X, the way it is usually done.
    this.games.ttt = {
      board: EMPTY_BOARD(),
      marks: { [first]: "X", [second]: "O" },
      turn: first,
      first,
      winner: null,
      line: null,
      draw: false,
    };
  }

  startTruths(keepResult = null) {
    const writer = this.ensureStarter("truths");
    this.games.truths = { ...freshGames().truths, writer, lastResult: keepResult };
  }

  startGuess() {
    const setter = this.ensureStarter("guess");
    this.games.guess = { ...freshGames().guess, setter };
  }

  /* ---------- messages ---------- */

  onMessage(ws, name, msg) {
    const g = this.games;
    const info = this.sockets.get(ws);
    const cid = info?.cid;

    // Everything except the keepalive means somebody is actually there.
    if (info && msg.type !== "ping") info.seen = Date.now();

    switch (msg.type) {
      case "ping":
        // The keepalive is also the only clock we have in here, so use it to
        // tidy up tabs that have gone quiet.
        this.sweepIdle();
        return;

      case "awake":
        // The page says you moved. Nothing to do: seen is already bumped.
        return;

      case "hello": {
        // The tab tells us which tab it is.
        if (info) info.cid = String(msg.cid || "");
        return this.broadcast();
      }

      case "open": {
        this.active = msg.game;
        if (msg.game === "ttt") this.startTtt();
        if (msg.game === "truths") this.startTruths();
        if (msg.game === "guess") this.startGuess();
        if (msg.game === "race" && !this.games.race) this.setupRace("bottle");
        return this.broadcast();
      }

      case "close":
        this.active = null;
        return this.broadcast();

      case "starter": {
        // Choose who goes first. Only before the round is under way.
        const game = String(msg.game);
        if (!["ttt", "truths", "guess", "charade"].includes(game)) return;
        if (this.inProgress(game)) throw new Error("Too late, you're mid-game.");
        const pick = String(msg.name);
        if (!this.roster().includes(pick)) return;
        this.starters[game] = pick;
        if (game === "ttt") this.startTtt();
        if (game === "truths") this.startTruths(g.truths.lastResult);
        if (game === "guess") this.startGuess();
        // Charades needs no setup here: the first turn is handed out when the
        // game starts, and from then on it passes by itself.
        return this.broadcast();
      }

      /* --- wheel --- */
      case "wheel:question": {
        // One shared question, so it follows whoever is typing. Tagged with
        // the tab it came from, so only that tab skips the update.
        g.wheel.question = String(msg.text || "").slice(0, 200);
        g.wheel.by = cid;
        return this.broadcast();
      }

      case "wheel:spinner": {
        // null means either of you can spin.
        const pick = msg.spinner === null ? null : String(msg.spinner);
        if (pick !== null && !this.roster().includes(pick)) return;
        g.wheel.spinner = pick;
        return this.broadcast();
      }

      case "wheel:spin": {
        if (g.wheel.spinner && g.wheel.spinner !== name) {
          throw new Error(`${g.wheel.spinner} is spinning this one.`);
        }
        const players = this.roster();
        const result = Room.pick(players);
        g.wheel = {
          ...g.wheel,
          question: String(msg.question || "").slice(0, 200),
          result,
          startedAt: Date.now(),
          duration: 3200,
        };
        // Both clients animate from the same timestamp to the same answer.
        this.send("wheel:spin", { wheel: g.wheel, players, spunBy: name });
        return this.broadcast();
      }

      /* --- tic tac toe --- */
      case "ttt:move": {
        const t = g.ttt;
        if (t.winner || t.draw) return;
        if (!t.marks[name]) return;
        if (t.turn !== name) return;
        const i = Number(msg.index);
        if (!Number.isInteger(i) || i < 0 || i > 8 || t.board[i]) return;

        t.board[i] = t.marks[name];
        const mark = t.marks[name];
        const line = LINES.find(l => l.every(k => t.board[k] === mark));
        if (line) { t.winner = name; t.line = line; }
        else if (t.board.every(Boolean)) t.draw = true;
        else t.turn = this.other(name);

        // Round over, so the other one opens next time.
        if (t.winner || t.draw) this.flip("ttt");
        return this.broadcast();
      }

      case "ttt:reset":
        this.startTtt();
        return this.broadcast();

      /* --- two truths and a lie --- */
      case "truths:submit": {
        if (g.truths.writer && g.truths.writer !== name) {
          throw new Error(`${g.truths.writer} is writing this round.`);
        }
        const statements = (msg.statements || []).map(s => String(s).slice(0, 200));
        if (statements.length !== 3 || statements.some(s => !s.trim())) {
          throw new Error("All three need filling in.");
        }
        const lie = Number(msg.lieIndex);
        if (![0, 1, 2].includes(lie)) throw new Error("Mark which one is the lie.");
        g.truths = { writer: name, statements, lieIndex: lie, picked: null, revealed: false, lastResult: null };
        return this.broadcast();
      }

      case "truths:pick": {
        const t = g.truths;
        if (!t.statements || t.revealed) return;
        if (t.writer === name) throw new Error("You wrote these.");
        const pick = Number(msg.index);
        if (![0, 1, 2].includes(pick)) return;
        t.picked = pick;
        t.revealed = true;
        t.lastResult = pick === t.lieIndex ? `${name} spotted it.` : `${t.writer} got away with it.`;
        this.flip("truths");
        return this.broadcast();
      }

      case "truths:next": {
        const carry = g.truths.lastResult;
        this.startTruths(carry);
        return this.broadcast();
      }

      /* --- guess the number --- */
      case "guess:set": {
        if (g.guess.setter && g.guess.setter !== name) {
          throw new Error(`${g.guess.setter} is setting this round.`);
        }
        const min = Number(msg.min), max = Number(msg.max), secret = Number(msg.secret);
        if (!Number.isInteger(min) || !Number.isInteger(max) || min >= max) throw new Error("Check the range.");
        if (!Number.isInteger(secret) || secret < min || secret > max) throw new Error("Your number is outside the range.");
        g.guess = { ...freshGames().guess, setter: name, min, max, secret };
        return this.broadcast();
      }

      case "guess:typing": {
        // You each type your own line, so this is a preview, not a shared box.
        const text = String(msg.text || "").slice(0, 300);
        g.guess.typing = text ? { by: name, cid, text } : null;
        return this.broadcast();
      }

      case "guess:say": {
        const text = String(msg.text || "").trim().slice(0, 300);
        if (!text) return;
        if (g.guess.secret === null || g.guess.over) return;
        if (g.guess.typing && g.guess.typing.cid === cid) g.guess.typing = null;
        g.guess.log.push({ from: name, text });
        if (g.guess.log.length > 200) g.guess.log.shift();
        return this.broadcast();
      }

      case "guess:final": {
        const gg = g.guess;
        if (gg.secret === null || gg.over) return;
        if (gg.setter === name) throw new Error("You set it.");
        const n = Number(msg.value);
        if (!Number.isInteger(n)) throw new Error("Numbers only.");
        gg.over = true;
        if (n === gg.secret) {
          gg.winner = name;
          gg.reason = `${n} was it.`;
        } else {
          gg.winner = gg.setter;
          gg.reason = `${n} was wrong. It was ${gg.secret}.`;
        }
        gg.log.push({ from: name, text: `Final answer: ${n}` });
        this.flip("guess");
        return this.broadcast();
      }

      case "guess:reset":
        this.startGuess();
        return this.broadcast();

      /* --- races --- */
      case "race:task":
        this.setupRace(String(msg.task));
        return this.broadcast();

      case "race:again":
        this.setupRace(this.games.race ? this.games.race.task : "bottle");
        return this.broadcast();

      case "race:ready": {
        const r = g.race;
        if (!r) return;
        // Once the countdown has started, stop fiddling with it.
        if (r.startAt) return;
        r.ready[name] = msg.ready !== false;
        if (this.roster().every(p => r.ready[p])) {
          // Same timestamp for both, so 3-2-1 lands together.
          r.startAt = Date.now() + 3200;
        }
        return this.broadcast();
      }

      case "race:tap": {
        const r = g.race;
        if (!r || r.task !== "bottle" || !this.raceLive(name)) return;
        const by = Math.min(10, Math.max(1, Number(msg.n) || 1));
        r.taps[name] = Math.min(r.target, (r.taps[name] || 0) + by);
        if (r.taps[name] >= r.target) this.finishRace(name);
        return this.broadcast();
      }

      case "race:dot": {
        const r = g.race;
        if (!r || r.task !== "dots" || !this.raceLive(name)) return;
        const i = Number(msg.index);
        if (r.seq[r.at[name]] === i) {
          r.at[name] += 1;
          if (r.at[name] >= r.seq.length) this.finishRace(name);
        } else {
          // Wrong one sends you back to the start. Look before you tap.
          r.at[name] = 0;
          r.slips[name] += 1;
        }
        return this.broadcast();
      }

      case "race:hanoi": {
        const r = g.race;
        if (!r || r.task !== "hanoi" || !this.raceLive(name)) return;
        const from = Number(msg.from), to = Number(msg.to);
        if (![0,1,2].includes(from) || ![0,1,2].includes(to) || from === to) return;
        const pegs = r.pegs[name];
        const disc = pegs[from][pegs[from].length - 1];
        if (!disc) return;
        const onto = pegs[to][pegs[to].length - 1];
        if (onto && onto < disc) throw new Error("Big discs don't go on small ones.");
        pegs[from].pop();
        pegs[to].push(disc);
        r.moves[name] += 1;
        if (pegs[2].length === r.discs) this.finishRace(name);
        return this.broadcast();
      }

      case "race:type": {
        const r = g.race;
        if (!r || r.task !== "typing" || !this.raceLive(name)) return;
        r.typed[name] = String(msg.text || "").slice(0, 300);
        if (r.typed[name] === r.phrase) this.finishRace(name);
        return this.broadcast();
      }

      /* --- the truth round --- */
      // Setup choices are shared, so you are both looking at the same thing
      // before the clock starts.
      case "truth:limit": {
        const limit = Number(msg.limit);
        if ([120, 180, 300].includes(limit)) g.truth.limit = limit;
        return this.broadcast();
      }

      case "truth:mode": {
        const mode = msg.mode === "own" ? "own" : "auto";
        g.truth.mode = mode;
        return this.broadcast();
      }

      case "truth:theme": {
        if (THEMES.includes(msg.theme)) g.truth.theme = msg.theme;
        return this.broadcast();
      }

      case "truth:draft": {
        const t = g.truth;
        const i = Number(msg.index);
        if (!Number.isInteger(i) || i < 0 || i >= t.draft.length) return;
        t.draft[i] = String(msg.text || "").slice(0, 200);
        t.draftBy = { index: i, cid };
        return this.broadcast();
      }

      case "truth:draftAdd": {
        const t = g.truth;
        if (t.draft.length >= 10) throw new Error("Ten is plenty.");
        t.draft.push("");
        t.draftBy = null;
        return this.broadcast();
      }

      case "truth:draftRemove": {
        const t = g.truth;
        const i = Number(msg.index);
        if (!Number.isInteger(i) || t.draft.length <= 1) return;
        t.draft.splice(i, 1);
        t.draftBy = null;
        return this.broadcast();
      }

      case "truth:start": {
        const t = g.truth;
        let questions;
        if (t.mode === "own") {
          questions = t.draft.map(q => q.trim()).filter(Boolean).slice(0, 10);
          if (!questions.length) throw new Error("Write at least one question first.");
        } else {
          questions = Room.shuffled(deckFor(t.theme)).slice(0, 5);
        }
        this.games.truth = {
          ...t,
          phase: "writing",
          startAt: Date.now(),
          questions,
          answers: {},
          locked: {},
        };
        return this.broadcast();
      }

      case "truth:answer": {
        const t = g.truth;
        if (t.phase !== "writing") return;
        const i = Number(msg.index);
        if (!Number.isInteger(i) || i < 0 || i >= t.questions.length) return;
        if (!t.answers[name]) t.answers[name] = [];
        t.answers[name][i] = String(msg.text || "").slice(0, 500);
        return this.broadcast();
      }

      case "truth:lock": {
        const t = g.truth;
        if (t.phase !== "writing") return;
        t.locked[name] = true;
        const timeUp = Date.now() > t.startAt + t.limit * 1000;
        // Both hands down, or the clock ran out. Either way, open them up.
        if (timeUp || this.roster().every(p => t.locked[p])) t.phase = "done";
        return this.broadcast();
      }

      case "charade:mode": {
        const c = g.charade;
        if (c.phase !== "setup") return;
        c.mode = msg.mode === "own" ? "own" : "auto";
        return this.broadcast();
      }

      case "charade:theme": {
        const c = g.charade;
        if (c.phase !== "setup") return;
        if (CHARADE_THEMES.includes(msg.theme)) c.theme = msg.theme;
        return this.broadcast();
      }

      case "charade:limit": {
        const c = g.charade;
        if (c.phase !== "setup") return;
        const limit = Number(msg.limit);
        if (CHARADE_LIMITS.includes(limit)) c.limit = limit;
        return this.broadcast();
      }

      case "charade:draft": {
        const c = g.charade;
        const i = Number(msg.index);
        if (!Number.isInteger(i) || i < 0 || i >= c.draft.length) return;
        c.draft[i] = String(msg.text || "").slice(0, 120);
        c.draftBy = { index: i, cid };
        return this.broadcast();
      }

      case "charade:draftAdd": {
        const c = g.charade;
        if (c.draft.length >= CHARADE_MAX_OWN) throw new Error("Twenty is plenty.");
        c.draft.push("");
        c.draftBy = null;
        return this.broadcast();
      }

      case "charade:draftRemove": {
        const c = g.charade;
        const i = Number(msg.index);
        if (!Number.isInteger(i) || c.draft.length <= 1) return;
        c.draft.splice(i, 1);
        c.draftBy = null;
        return this.broadcast();
      }

      case "charade:start": {
        const c = g.charade;
        if (c.phase !== "setup") return;
        let pool;
        if (c.mode === "own") {
          pool = Room.shuffled(
            [...new Set(c.draft.map(p => p.trim()).filter(Boolean))]
          ).slice(0, CHARADE_MAX_OWN);
          if (!pool.length) throw new Error("Write at least one phrase first.");
        } else {
          pool = Room.shuffled(charadeDeckFor(c.theme));
        }
        g.charade = {
          ...c,
          phase: "ready",
          teller: this.ensureStarter("charade"),
          startAt: 0, endsAt: 0, phrase: "", pool,
          got: {}, missed: {}, skipped: {}, lastRound: null, turns: 0,
        };
        return this.broadcast();
      }

      // Every turn starts by hand. Nobody gets a phrase sprung on them while
      // they are still reading the last one.
      case "charade:go": {
        const c = g.charade;
        if (c.phase !== "ready") return;
        if (c.teller !== name) throw new Error("Not your turn to describe.");
        if (!this.dealPhrase()) return this.broadcast();
        c.startAt = Date.now();
        c.endsAt = c.startAt + c.limit * 1000;
        c.phase = "live";
        return this.broadcast();
      }

      case "charade:got": {
        const c = g.charade;
        if (c.phase !== "live") return;
        if (c.teller !== name) throw new Error("Only the one describing can call it.");
        this.passCharade("got");
        return this.broadcast();
      }

      // A new phrase, but the clock keeps going. Ditching one costs you time.
      case "charade:skip": {
        const c = g.charade;
        if (c.phase !== "live") return;
        if (c.teller !== name) throw new Error("Only the one describing can skip.");
        if (!c.skipped[name]) c.skipped[name] = [];
        c.skipped[name].push(c.phrase);
        this.dealPhrase();   // may empty the pile, which ends the game
        return this.broadcast();
      }

      // The page says the clock is up. Checked here, because a page could say
      // it at any time and the clock is the server's, not the page's.
      case "charade:timeup": {
        const c = g.charade;
        if (c.phase !== "live" || !c.endsAt) return;
        if (Date.now() < c.endsAt - 500) return;
        this.passCharade("missed");
        return this.broadcast();
      }

      case "charade:end": {
        const c = g.charade;
        if (c.phase === "setup" || c.phase === "over") return;
        this.endCharade();
        return this.broadcast();
      }

      case "charade:reset": {
        // Back to the setup screen, holding on to what you picked last time.
        const c = g.charade;
        g.charade = {
          ...freshGames().charade,
          mode: c.mode, theme: c.theme, limit: c.limit, draft: c.draft,
        };
        return this.broadcast();
      }

      case "truth:reset": {
        // Back to the setup screen, but keep what you chose last time.
        const t = g.truth;
        this.games.truth = {
          ...freshGames().truth,
          mode: t.mode, theme: t.theme, limit: t.limit, draft: t.draft,
        };
        return this.broadcast();
      }
    }
  }
}
