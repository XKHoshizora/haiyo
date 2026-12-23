// Who there is and who knows whom, decided by the seed alone (run.mjs): the same seed and number of people give the same ids, friends,
// groups, Agents and lengths of history, so two runs of the load tool differ only by the code they ran. Pure: nothing here touches a
// database (seed.mjs writes it) or a clock.

/** A small seeded generator of numbers in [0, 1) (mulberry32). */
export function randomOf(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A uuid of the version-4 form from `random`. */
export function uuidOf(random) {
  const hex = Array.from({ length: 32 }, () => Math.floor(random() * 16).toString(16));
  hex[12] = "4";
  hex[16] = "89ab"[Math.floor(random() * 4)];
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

export const pick = (random, list) => list[Math.floor(random() * list.length)];

/** `count` different members of `list` (all of them when there are no more). */
export function some(random, list, count) {
  const rest = [...list];
  const out = [];
  while (out.length < count && rest.length > 0) out.push(rest.splice(Math.floor(random() * rest.length), 1)[0]);
  return out;
}

/** People know mostly the people of their own circle: this many of them. */
const CIRCLE = 25;
/** How likely two people of one circle are friends, and how many friends one makes elsewhere. */
const FRIENDS_INSIDE = 0.4;
const FRIENDS_OUTSIDE = 2;
/** Groups for each person there is; with 5 to 30 members (mostly small ones) everybody is in about four. */
const GROUPS_PER_PERSON = 0.35;
export const GROUP_MIN = 5;
export const GROUP_MAX = 30;

/**
 * The world of `people` people:
 * - people: {id, userId, sessionId, token, handle, name};
 * - agents: {id, ownerId, namePart, name, handle (as it is called: `owner.name`), proactive, conversationId, history};
 * - directs: {id, a, b (a < b), history}: one for every friendship;
 * - groups: {id, title, creatorId, memberIds, agentIds, history}.
 * `history`: how many messages it holds already.
 */
export function worldOf({ people: count, seed }) {
  const random = randomOf(seed);
  const people = Array.from({ length: count }, (_, i) => {
    const n = String(i + 1).padStart(5, "0");
    return { id: uuidOf(random), userId: uuidOf(random), sessionId: uuidOf(random), token: (uuidOf(random) + uuidOf(random)).replaceAll("-", ""), handle: `load_${n}`, name: `Person ${n}` };
  });

  const agents = [];
  for (const [i, p] of people.entries()) {
    const own = 1 + (random() < 0.5 ? 1 : 0) + (random() < 0.2 ? 1 : 0);
    for (let n = 1; n <= own; n += 1) {
      agents.push({
        id: uuidOf(random),
        ownerId: p.id,
        namePart: `helper_${n}`,
        handle: `${p.handle}.helper_${n}`,
        name: `Helper ${i + 1}-${n}`,
        proactive: random() < 0.5,
        conversationId: uuidOf(random),
        history: 10 + Math.floor(300 * random() ** 3),
      });
    }
  }
  const agentsOf = Map.groupBy(agents, (a) => a.ownerId);

  const pairs = new Map();
  const befriend = (x, y) => {
    if (x.id === y.id) return;
    const [a, b] = x.id < y.id ? [x.id, y.id] : [y.id, x.id];
    if (!pairs.has(`${a} ${b}`)) pairs.set(`${a} ${b}`, { a, b });
  };
  const circleOf = (i) => people.slice(Math.floor(i / CIRCLE) * CIRCLE, Math.floor(i / CIRCLE) * CIRCLE + CIRCLE);
  for (const [i, p] of people.entries()) {
    for (const other of circleOf(i)) if (other.id > p.id && random() < FRIENDS_INSIDE) befriend(p, other);
    for (let k = 0; k < FRIENDS_OUTSIDE; k += 1) befriend(p, pick(random, people));
  }
  const directs = [...pairs.values()].map(({ a, b }) => ({ id: uuidOf(random), a, b, history: 5 + Math.floor(400 * random() ** 4) }));

  const groups = Array.from({ length: Math.max(1, Math.round(count * GROUPS_PER_PERSON)) }, (_, n) => {
    const size = Math.min(count, GROUP_MIN + Math.floor((GROUP_MAX - GROUP_MIN + 1) * random() ** 2));
    const at = Math.floor(random() * count);
    const inside = some(random, circleOf(at), size);
    // (A group larger than its circle, or a circle cut short at the end of the list, is filled from everybody.)
    const members = new Map(inside.map((p) => [p.id, p]));
    while (members.size < size) {
      const p = pick(random, people);
      members.set(p.id, p);
    }
    const memberIds = [...members.keys()];
    const agentIds = random() < 0.6 ? some(random, memberIds.flatMap((id) => agentsOf.get(id) ?? []), random() < 0.5 ? 1 : 2).map((a) => a.id) : [];
    return { id: uuidOf(random), title: `Group ${n + 1}`, creatorId: memberIds[0], memberIds, agentIds, history: 50 + Math.floor(1500 * random() ** 3) };
  });
  return { people, agents, directs, groups };
}

/** What the world holds, as counts (the output names nobody). */
export function sizeOf(world) {
  const sum = (list) => list.reduce((n, c) => n + c.history, 0);
  return {
    people: world.people.length,
    agents: world.agents.length,
    friendships: world.directs.length,
    groups: world.groups.length,
    largestGroup: Math.max(...world.groups.map((g) => g.memberIds.length)),
    messages: sum(world.directs) + sum(world.groups) + sum(world.agents),
  };
}
