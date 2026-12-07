/* The room. One Durable Object holds the live game for both players.
 *
 * State lives in memory only. Nothing is written to storage, so when both
 * tabs close and the object is evicted the game is gone. That is deliberate:
 * these games are meant to be played, not kept.
 *
 * Secrets inside a game (which statement is the lie, the hidden number) are
 * stripped per recipient in stateFor(), so a player cannot read the answer
 * out of their own websocket traffic.
 */

const EMPTY_BOARD = () => Array(9).fill(null);
const LINES = [
  [0,1,2],[3,4,5],[6,7,8],
  [0,3,6],[1,4,7],[2,5,8],
  [0,4,8],[2,4,6],
];

function freshGames() {
  return {
    wheel: { question: "", by: null, result: null, startedAt: 0, duration: 0, spinner: null },
    ttt: { board: EMPTY_BOARD(), marks: {}, turn: null, winner: null, line: null, draw: false },
    truths: { writer: null, statements: null, lieIndex: null, picked: null, revealed: false, lastResult: null },
    guess: { setter: null, min: 1, max: 100, secret: null, log: [], over: false, winner: null, reason: "", typing: null },
  };
}

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sockets = new Map();   // ws -> name
    this.active = null;         // which game is on the table
    this.games = freshGames();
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
    this.sockets.set(server, name);

    server.addEventListener("message", ev => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      try { this.onMessage(name, msg); } catch (err) {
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

  who() {
    return [...new Set(this.sockets.values())];
  }

  other(name) {
    return this.roster().find(n => n !== name) || null;
  }

  stateFor(name) {
    const g = this.games;
    return {
      type: "state",
      you: name,
      players: this.who(),      // who is online right now
      roster: this.roster(),    // both of you, always
      active: this.active,
      wheel: g.wheel,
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
        // Only show the other person's draft. Yours is already in your box.
        typing: g.guess.typing && g.guess.typing.by !== name ? g.guess.typing : null,
      },
    };
  }

  broadcast() {
    for (const [ws, name] of this.sockets) {
      try { ws.send(JSON.stringify(this.stateFor(name))); } catch {}
    }
  }

  send(type, data) {
    for (const [ws] of this.sockets) {
      try { ws.send(JSON.stringify({ type, ...data })); } catch {}
    }
  }

  static pick(list) {
    const bits = new Uint32Array(1);
    crypto.getRandomValues(bits);
    return list[bits[0] % list.length];
  }

  /* ---------- messages ---------- */

  onMessage(name, msg) {
    const g = this.games;

    switch (msg.type) {
      case "ping":
        return;

      case "open": {
        // Switching games resets the one you are opening.
        this.active = msg.game;
        if (msg.game === "ttt") this.resetTtt();
        if (msg.game === "truths") g.truths = freshGames().truths;
        if (msg.game === "guess") g.guess = freshGames().guess;
        return this.broadcast();
      }

      case "close":
        this.active = null;
        return this.broadcast();

      /* --- wheel --- */
      case "wheel:question": {
        // One shared question, so it follows whoever is typing.
        g.wheel.question = String(msg.text || "").slice(0, 200);
        g.wheel.by = name;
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
        else t.turn = this.other(name) || name;
        return this.broadcast();
      }

      case "ttt:reset":
        this.resetTtt();
        return this.broadcast();

      /* --- two truths and a lie --- */
      case "truths:submit": {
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
        return this.broadcast();
      }

      case "truths:next": {
        // Swap roles so you take turns.
        const previous = g.truths.writer;
        g.truths = freshGames().truths;
        g.truths.writer = null;
        g.truths.lastResult = previous ? `${this.other(previous) || "Someone"}'s turn to write.` : null;
        return this.broadcast();
      }

      /* --- guess the number --- */
      case "guess:set": {
        const min = Number(msg.min), max = Number(msg.max), secret = Number(msg.secret);
        if (!Number.isInteger(min) || !Number.isInteger(max) || min >= max) throw new Error("Check the range.");
        if (!Number.isInteger(secret) || secret < min || secret > max) throw new Error("Your number is outside the range.");
        g.guess = { setter: name, min, max, secret, log: [], over: false, winner: null, reason: "" };
        return this.broadcast();
      }

      case "guess:typing": {
        // You each type your own line, so this is a preview, not a shared box.
        const text = String(msg.text || "").slice(0, 300);
        g.guess.typing = text ? { by: name, text } : null;
        return this.broadcast();
      }

      case "guess:say": {
        const text = String(msg.text || "").trim().slice(0, 300);
        if (!text) return;
        if (g.guess.secret === null || g.guess.over) return;
        if (g.guess.typing && g.guess.typing.by === name) g.guess.typing = null;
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
        return this.broadcast();
      }

      case "guess:reset":
        g.guess = freshGames().guess;
        return this.broadcast();
    }
  }

  resetTtt() {
    // Marks come from the roster so they stay the same whoever is online.
    const players = this.roster();
    const first = Room.pick(players);
    const marks = { [players[0]]: "X", [players[1]]: "O" };
    this.games.ttt = {
      board: EMPTY_BOARD(),
      marks,
      turn: first,
      winner: null,
      line: null,
      draw: false,
    };
  }
}
