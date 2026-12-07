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
  };
}

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sockets = new Map();   // ws -> { name, cid }
    this.active = null;         // which game is on the table
    this.games = freshGames();
    this.starters = { ttt: null, truths: null, guess: null };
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
    this.sockets.set(server, { name, cid: null });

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

  // Called when a round finishes, so the next one starts with the other person.
  flip(game) {
    if (this.starters[game]) this.starters[game] = this.other(this.starters[game]);
  }

  // True once a round is under way and the starter can no longer be changed.
  inProgress(game) {
    const g = this.games;
    if (game === "ttt") return g.ttt.board.some(Boolean) && !g.ttt.winner && !g.ttt.draw;
    if (game === "truths") return !!g.truths.statements && !g.truths.revealed;
    if (game === "guess") return g.guess.secret !== null && !g.guess.over;
    return false;
  }

  stateFor(name, cid) {
    const g = this.games;
    return {
      type: "state",
      you: name,
      players: this.who(),      // who is online right now
      roster: this.roster(),    // both of you, always
      active: this.active,
      starters: this.starters,
      locked: {                 // can the starter still be changed?
        ttt: this.inProgress("ttt"),
        truths: this.inProgress("truths"),
        guess: this.inProgress("guess"),
      },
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
        // Only show drafts from other tabs. Yours is already in your box.
        typing: g.guess.typing && g.guess.typing.cid !== cid ? g.guess.typing : null,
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

    switch (msg.type) {
      case "ping":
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
        return this.broadcast();
      }

      case "close":
        this.active = null;
        return this.broadcast();

      case "starter": {
        // Choose who goes first. Only before the round is under way.
        const game = String(msg.game);
        if (!["ttt", "truths", "guess"].includes(game)) return;
        if (this.inProgress(game)) throw new Error("Too late, you're mid-game.");
        const pick = String(msg.name);
        if (!this.roster().includes(pick)) return;
        this.starters[game] = pick;
        if (game === "ttt") this.startTtt();
        if (game === "truths") this.startTruths(g.truths.lastResult);
        if (game === "guess") this.startGuess();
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
    }
  }
}
