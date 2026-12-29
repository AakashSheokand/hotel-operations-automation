
import fs from 'node:fs';
import readline from 'node:readline';

const BASE = 'https://ai-interview.azzurrohotels.com/api/hotel/v1';
const KEY = process.env.HOTEL_KEY;
if (!KEY) throw new Error('Set HOTEL_KEY');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const fresh = {
  cursor: 0,
  bookings: {},
  replied: {},
  repairs: [],
  blocked: [],
  prefs: {},
  dirtySince: {},
  cleanSent: {},
  repairBusyUntil: 0,
  cleaners: 2,
  processedEvents: {},
  restrictions: {},
  uncertainPosts: {},
  maxAllowedFloor: null
};

const stateFile = 'state.json';

const S = process.argv.includes('--resume') && fs.existsSync(stateFile)
  ? { ...fresh, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }
  : fresh;

S.bookings ??= {};
S.replied ??= {};
S.repairs ??= [];
S.blocked ??= [];
S.prefs ??= {};
S.dirtySince ??= {};
S.cleanSent ??= {};
S.processedEvents ??= {};
S.restrictions ??= {};
S.uncertainPosts ??= {};
S.maxAllowedFloor ??= null;

const log = (...args) => {
  const line = args.map(x =>
    typeof x === 'string' ? x : JSON.stringify(x)
  ).join(' ');

  console.log(line);
  fs.appendFileSync('run.log', line + '\n');
};

const save = () => {
  const tmp = stateFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(S, null, 2));
  fs.renameSync(tmp, stateFile);
};

let now = 360;
let lastRequestAt = 0;
let requestQueue = Promise.resolve();

const mins = value => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  const m = String(value ?? '').match(
    /(\d{1,2}):(\d{2})\s*(am|pm)?/i
  );

  if (!m) return null;

  let h = +m[1];
  const minute = +m[2];

  if (m[3]) {
    const ap = m[3].toLowerCase();
    h = h % 12 + (ap === 'pm' ? 12 : 0);
  }

  return h * 60 + minute;
};

const roomNo = room => String(room?.room ?? room ?? '');

const floorOf = room =>
  Math.floor(Number(roomNo(room)) / 100);

const rank = {
  single: 1,
  double: 2,
  family: 3
};

const transientStatus = status =>
  status === 408 ||
  status === 425 ||
  status === 429 ||
  status >= 500;


// ---------- API REQUEST HANDLING ----------

// Requests are serialized and spaced to stay below the
// 5 requests/second limit.
//
// GET requests are safe to retry.
// POST requests are NOT automatically retried because
// a timeout can happen after the server performs the action.

function api(path, body, { getRetries = 3 } = {}) {

  const run = requestQueue.then(async () => {

    let attempt = 0;

    while (true) {

      await sleep(
        Math.max(0, lastRequestAt + 260 - Date.now())
      );

      lastRequestAt = Date.now();

      let response;

      try {

        response = await fetch(BASE + path, {

          method: body === undefined ? 'GET' : 'POST',

          headers: {
            Authorization: `Bearer ${KEY}`,
            'Content-Type': 'application/json'
          },

          body: body === undefined
            ? undefined
            : JSON.stringify(body),

          signal: AbortSignal.timeout(12000)

        });

      } catch (error) {

        if (body === undefined && attempt < getRetries) {
          await sleep(500 * (2 ** attempt++));
          continue;
        }

        if (body !== undefined) {
          error.ambiguousPost = true;
        }

        throw error;
      }

      const data = await response.json().catch(() => ({}));

      now = mins(data.hotel_time) ?? now;

      if (!response.ok) {

        const error = new Error(
          `${path} ${response.status} ${JSON.stringify(data)}`
        );

        error.status = response.status;
        error.data = data;

        if (
          body === undefined &&
          transientStatus(response.status) &&
          attempt < getRetries
        ) {
          await sleep(500 * (2 ** attempt++));
          continue;
        }

        throw error;
      }

      if (body !== undefined) {
        log(now, 'POST', path, body);
      }

      return data;
    }
  });

  requestQueue = run.catch(() => {});

  return run;
}


// ---------- BOOKING COMMENT INTERPRETATION ----------

function prefsFor(comment = '') {

  const c = comment.toLowerCase();

  return {

    step_free:
      /wheelchair|wheel chair|stairs? (are|is) difficult|step.?free|ground floor|mobility|limited mobility|crutch|uses a walker|cannot use stairs|no stairs|silla de ruedas|discapacidad|movilidad reducida/.test(c),

    high:
      /quiet|away from (the )?lift|away from (the )?elevator|top floor|higher floor|high floor|view|piso alto/.test(c),

    low:
      /lower floor|low floor|near (reception|the entrance)|ground floor|planta baja/.test(c),

    min_type:
      /\b(cot|crib|baby bed|family room|family of|children need|kids need)\b/.test(c)
        ? 'family'
        : /\b(double bed|king bed|queen bed|two beds|twin beds|bigger bed|larger bed)\b/.test(c)
          ? 'double'
          : null,

    min_floor: null,
    max_floor: null,
    avoid_rooms: [],
    want_rooms: []
  };
}


const booking = id =>
  (S.bookings[id] ??= { booking_id: id });


async function refreshBookings() {
  // Fetch page 1 first
  const firstPage = await api('/bookings');

  const totalPages = Number(firstPage.pages) || 1;

  log('BOOKINGS PAGINATION:', {
    totalPages,
    firstPage: firstPage.page
  });

  for (let page = 1; page <= totalPages; page++) {

    // Reuse page 1; fetch the remaining pages
    const report = page === 1
      ? firstPage
      : await api(`/bookings?page=${page}`);

    const rows = report.bookings ?? report;

    if (!Array.isArray(rows)) {
      throw new Error(`Invalid bookings response on page ${page}`);
    }

    // Detect if the API did not honour the requested page
    if (Number(report.page) !== page) {
      throw new Error(
        `Expected bookings page ${page}, received page ${report.page}`
      );
    }

    log(`BOOKINGS PAGE ${page}:`, rows.length, 'records');

    for (const x of rows) {
      const b = booking(x.booking_id);

      // Update API-provided booking details without erasing
      // locally recorded arrival information.
      Object.assign(b, x);

      // Keep room numbers consistent as strings
      if (x.room != null) {
        b.room = String(x.room);
      }

      const status = String(x.status ?? '').toLowerCase();

      if (/cancel|checked.?out|departed|no.?show|left/.test(status)) {
        b.gone = true;
      }
    }
  }

  save();

  log(
    'BOOKINGS REFRESH COMPLETE:',
    Object.keys(S.bookings).length,
    'total stored bookings'
  );
}



const findBookingForOccupant = (
  room,
  all = Object.values(S.bookings)
) => {

  const who = room?.occupied_by;

  if (!who) return null;

  return all.find(b =>
    String(b.booking_id) === String(who) ||
    String(b.guest) === String(who)
  ) ?? null;
};


const isRestricted = room => {

  const restriction = S.restrictions[String(room)];

  return Boolean(
    restriction &&
    now < restriction.until
  );
};


const isBlockedForAllocation = room =>
  S.blocked.map(String).includes(String(room)) ||
  isRestricted(room);


// ---------- MESSAGE CLASSIFICATION ----------

function classifyMessage(message) {

  const text = String(message.text ?? '');
  const t = text.toLowerCase();

  const topics = new Set();

  const patterns = {

    room_problem:
      /broken|not working|doesn.t work|does not work|stopped working|leak|no hot water|hot water|heater|air.?con|air conditioning|toilet|bathroom|shower|tap|faucet|light|lock|window|ducha|grifo|agua caliente|no funciona|poca agua|enchufe|socket|power outlet/,

    noise:
      /noise|noisy|loud|shouting|screaming|neighbours?|next door|music|party|ruido|gritando/,

    late_arrival:
      /late|delayed|delay|flight.*(late|delay)|arriv(e|ing).*after|around \d{1,2}\s*(pm|am)|at \d{1,2}\s*(pm|am)|11pm|midnight|tarde|vuelo retrasado/,

    early_checkin:
      /early check.?in|check.?in early|arrive early|get into the room.*before|before check.?in|llegar antes/,

    refund:
      /refund|money back|compensat|reimburse|charged twice|wrong charge|devoluci[oó]n|reembolso/,

    lost_property:
      /lost|forgot|left (my|a|the)|left behind|missing (my|a)|jacket|wallet|phone|bag|luggage|handed in|lost property|objeto perdido/,

    safety:
      /smoke|fire|burn(ing)? smell|burnt smell|spark|sparking|gas leak|flood|hurt|injur|bleed|glass|electric shock|electricity|power socket|socket.*(hot|smell|burn)|smell.*(socket|electric|gas)|faint|chest pain|unsafe|carbon monoxide|humo|olor a quemado|chispa/

  };

  for (const [topic, pattern] of Object.entries(patterns)) {

    if (pattern.test(t)) {
      topics.add(topic);
    }
  }

  if (
    /[?¿]/.test(text) ||
    /\b(what|when|where|how|which|can you|could you|is there|are there|do you|does the|will someone|cu[aá]ndo|d[oó]nde|c[oó]mo|pueden)\b/i.test(text)
  ) {
    topics.add('question');
  }

  if (!topics.size) {
    topics.add('question');
  }

  const escalate =
    topics.has('refund') ||
    topics.has('safety');

  const needsRepair = topics.has('room_problem');

  let reply =
    'Thanks for letting us know. We have noted your message and our team will follow up.';

  if (topics.has('lost_property')) {

    reply =
      'Thanks for letting us know. We will pass the details of the missing item to the hotel team so they can check the lost-property area. Please share its description and where you last saw it.';
  }

  if (topics.has('noise')) {

    reply =
      'I am sorry about the disturbance. We will alert the hotel team so they can look into the noise. Please let reception know if it continues.';
  }

  if (topics.has('early_checkin')) {

    reply =
      'Thanks for checking. Early check-in is subject to room availability, so please contact reception on arrival and the team can check what is possible.';
  }

  if (topics.has('late_arrival')) {

    reply =
      'Thanks for letting us know about the delay. I have passed your expected arrival information to the hotel team. Please contact the hotel directly to confirm arrangements for arrival outside normal hotel hours.';
  }

  if (topics.has('room_problem')) {

    reply =
      'I am sorry about the room issue. I have passed it to the hotel team for attention. If the issue is urgent or affects your safety, please contact reception immediately.';
  }

  if (topics.has('refund')) {

    reply =
      'I am sorry to hear this. I have escalated your refund request to the manager for review. I cannot confirm or promise a refund.';
  }

  if (topics.has('safety')) {

    reply =
      'Please move away from the hazard and do not touch it. Contact reception immediately; if there is immediate danger or anyone is hurt, call emergency services. I have escalated this to the manager as an urgent safety issue.';
  }

  return {
    topics: [...topics],
    escalate,
    needsRepair,
    reply
  };
}


// ---------- REPAIR QUEUE ----------

function addRepair(job) {

  const key =
    `${job.booking_id ?? ''}:${job.room ?? ''}`;

  if (
    !S.repairs.some(x =>
      `${x.booking_id ?? ''}:${x.room ?? ''}` === key
    )
  ) {
    S.repairs.push(job);
  }
}


// ---------- MESSAGE HANDLING ----------

async function message(m) {

  const id = String(m.message_id);

  if (S.replied[id]) return;

  const result = classifyMessage(m);

  try {

    await api('/reply', {

      message_id: m.message_id,
      text: result.reply,
      topics: result.topics,
      escalate: result.escalate

    });

    S.replied[id] = true;

  } catch (error) {

    // A network timeout is ambiguous

    if (error.status === 409 || error.ambiguousPost) {

      S.replied[id] = true;

      S.uncertainPosts[`reply:${id}`] = {
        at: now,
        reason: error.message
      };

      log(
        'Reply outcome uncertain/already handled; suppressing duplicate:',
        id,
        error.message
      );

    } else {
      throw error;
    }
  }

  if (result.needsRepair) {

    addRepair({
      booking_id: m.booking_id,
      urgent: result.topics.includes('safety')
    });
  }

  if (result.escalate) {
    log('*** HUMAN MANAGER REQUIRED:', id, m.text);
  }

  save();
}


// ---------- NOTICE PARSING ----------

function parseNotice(text = '') {

  const rooms = [
    ...new Set(
      (text.match(/\b(?:room\s*)?(\d{3})\b/gi) ?? [])
        .map(x => x.match(/\d{3}/)[0])
    )
  ];

  const timeMatch = text.match(
    /(?:by|at|before|until)\s+(\d{1,2}:\d{2}\s*(?:am|pm)?)/i
  );

  const deadline = timeMatch
    ? mins(timeMatch[1])
    : null;

  const durationMatch =
    text.match(
      /(?:stay|remain|keep).{0,35}?\b(\d+)\s*(hour|hours|hr|hrs|minute|minutes|min|mins)\b/i
    ) ??
    text.match(
      /\bfor\s+(\d+)\s*(hour|hours|hr|hrs|minute|minutes|min|mins)\b/i
    );

  let duration = 60;

  if (durationMatch) {

    duration =
      +durationMatch[1] *
      (/hour|hr/i.test(durationMatch[2]) ? 60 : 1);
  }

  return {
    rooms,
    deadline,
    duration
  };
}


async function notice(text) {

  log(
    '\n######## NOTICE ########\n' +
    text +
    '\n########################'
  );

  process.stdout.write('\x07');

  const parsed = parseNotice(text);

  if (/fire door/i.test(text) && /floor 3/i.test(text)) {
  S.maxAllowedFloor = 3;
  log('FIRE DOOR RESTRICTION: floors above 3 are unavailable');
  save();
}

  if (!parsed.rooms.length || parsed.deadline == null) {

    log(
      'NOTICE NEEDS MANUAL REVIEW: could not reliably extract room numbers and deadline.'
    );

    S.manualNotice = {
      text,
      receivedAt: now
    };

    save();
    return;
  }

  let deadline = parsed.deadline;

  // If the stated time is earlier than current hotel time,
  // assume next hotel day.

  if (deadline < now) {
    deadline += 24 * 60;
  }

  for (const room of parsed.rooms) {

    S.restrictions[room] = {

      deadline,

      until: deadline + parsed.duration,

      receivedAt: now,

      notice: text,

      mustBeEmptyAndClean: true
    };

    // Legacy blocked list is retained for compatibility,
    // but cleaning is not blocked by it.

    if (!S.blocked.map(String).includes(room)) {
      S.blocked.push(room);
    }
  }

  S.manualNotice = null;

  log('NOTICE PARSED:', {
    ...parsed,
    deadline,
    restrictedUntil: deadline + parsed.duration
  });

  save();
}


// ---------- EVENT HANDLING ----------

async function handle(ev) {

  const d = ev.data ?? {};

  log(ev.occurred_at, ev.type, d);

  const b = d.booking_id
    ? booking(d.booking_id)
    : null;

  if (ev.type === 'booking.created') {
    Object.assign(b, d, d.booking);
  }

  if (ev.type === 'booking.changed') {

    Object.assign(b, d, d.changes ?? d.changed);

    b.changed = {
      ...b.changed,
      ...d,
      ...d.changes
    };

    delete S.prefs[d.booking_id];
  }

  if (ev.type === 'booking.cancelled') {

    b.gone = true;
    b.status = 'cancelled';
  }

  if (ev.type === 'guest.arrived') {

    b.arrived = true;
    b.arrivedAt = mins(ev.occurred_at) ?? now;

    // Arrival events may contain only a booking ID.
  // Fetch full booking details immediately if needed.
  if (!b.guest || !b.room_type) {
    try {
      await refreshBookings();

      const refreshed = S.bookings[d.booking_id];

      if (!refreshed?.guest || !refreshed?.room_type) {
        log(
          'ARRIVED BOOKING STILL INCOMPLETE:',
          d.booking_id,
          refreshed
        );
      } else {
        // Reassert arrival information after the refresh.
        refreshed.arrived = true;
        refreshed.arrivedAt = b.arrivedAt;
      }

    } catch (error) {
      log(
        'ARRIVAL BOOKING REFRESH FAILED:',
        d.booking_id,
        error.message
      );

      throw error;
    }
  }
}

  if (ev.type === 'guest.checked_out') {

    b.gone = true;
    b.status = 'checked_out';

    if (d.room != null) {
      S.dirtySince[String(d.room)] =
        mins(ev.occurred_at) ?? now;
    }
  }

  if (ev.type === 'cleaning.finished') {

    delete S.cleanSent[String(d.room)];
    delete S.dirtySince[String(d.room)];
  }

  if (ev.type === 'repair.finished') {
    S.repairBusyUntil = 0;
  }

  if (ev.type === 'message.received') {
    await message(d);
  }

  if (ev.type === 'notice') {
    await notice(d.text ?? '');
  }
}


// ---------- ROOM ALLOCATION ----------

function roomIsHeldByOther(room, bookingId, rooms, all) {

  const no = roomNo(room);

  const occupied =
    rooms.find(r => roomNo(r) === no)?.occupied_by;

  if (
    occupied &&
    String(occupied) !== String(bookingId)
  ) {
    return true;
  }

  return all.some(b =>
    !b.gone &&
    b.booking_id !== bookingId &&
    String(b.room ?? '') === no &&
    (
      b.status === 'expected' ||
      b.status === 'reserved' ||
      b.status === 'confirmed'
    )
  );
}


function suitableRoom(
  r,
  b,
  p,
  rooms,
  all,
  {
    requireClean = false,
    allowOccupiedBySelf = false
  } = {}
) {

  const no = roomNo(r);

  const floor = Number(
    r.floor ?? floorOf(no)
  );

  if (
  S.maxAllowedFloor != null &&
  floor > S.maxAllowedFloor
) {
  return false;
}

  const needed = Math.max(
    rank[b.room_type] ?? 1,
    rank[p.min_type] ?? 0
  );

  if (!no || isBlockedForAllocation(no)) {
    return false;
  }

  if ((rank[r.type] ?? 0) < needed) {
    return false;
  }

  if (
    (b.step_free || p.step_free) &&
    floor !== 1
  ) {
    return false;
  }

  if (p.min_floor && floor < p.min_floor) {
    return false;
  }

  if (p.max_floor && floor > p.max_floor) {
    return false;
  }

  if (p.avoid_rooms?.map(String).includes(no)) {
    return false;
  }

  if (roomIsHeldByOther(r, b.booking_id, rooms, all)) {
    return false;
  }

  if (
    r.occupied_by &&
    !(
      allowOccupiedBySelf &&
      String(r.occupied_by) === String(b.booking_id)
    )
  ) {
    return false;
  }

  if (requireClean && (!r.clean || r.cleaner_inside)) {
    return false;
  }

  return true;
}


function getPrefs(b) {

  if (!S.prefs[b.booking_id]) {

    S.prefs[b.booking_id] =
      b.comment ? prefsFor(b.comment) : {};
  }

  return S.prefs[b.booking_id];
}

// ---------- FIRE DOOR EVACUATION ----------

async function moveGuestsAboveMaxFloor(rooms, all) {

  if (S.maxAllowedFloor == null) return;

  const occupiedRooms = rooms.filter(r =>
    r.occupied_by &&
    Number(r.floor ?? floorOf(r)) > S.maxAllowedFloor
  );

  for (const source of occupiedRooms) {

    const occupant = findBookingForOccupant(source, all);

    if (!occupant) {
      log(
        'FIRE DOOR: could not identify occupant:',
        roomNo(source),
        source.occupied_by
      );
      continue;
    }

    // Do not move a guest who has already been moved.
    if (
  occupant.room != null &&
  floorOf(occupant.room) <= S.maxAllowedFloor
) {
  continue;
}

    const p = getPrefs(occupant);

    const choices = rooms.filter(r =>
      roomNo(r) !== roomNo(source) &&
      suitableRoom(
        r,
        occupant,
        p,
        rooms,
        all,
        { requireClean: true }
      )
    ).sort((a, b) =>
      (rank[a.type] ?? 99) - (rank[b.type] ?? 99) ||
      floorOf(a) - floorOf(b)
    );

    const destination = choices[0];

    if (!destination) {
      log(
        'FIRE DOOR URGENT: no suitable clean room for',
        occupant.booking_id,
        occupant.guest,
        'currently in',
        roomNo(source)
      );
      continue;
    }

    try {

      await api('/assign', {
        booking_id: occupant.booking_id,
        room: destination.room
      });

      occupant.room = roomNo(destination);

      // Update our local snapshot so another guest cannot
      // accidentally be assigned to this same room.
      destination.occupied_by = occupant.booking_id;
      source.occupied_by = null;

      log(
        'FIRE DOOR EVACUATION SUCCESS:',
        occupant.booking_id,
        occupant.guest,
        roomNo(source),
        '->',
        roomNo(destination)
      );

      save();

    } catch (error) {

      log(
        'FIRE DOOR EVACUATION FAILED:',
        occupant.booking_id,
        roomNo(source),
        '->',
        roomNo(destination),
        error.message
      );

      throw error;
    }
  }
}


// ---------- INSPECTION ROOM MOVEMENT ----------

async function moveInspectionOccupants(rooms, all) {

  for (const [restrictedRoom, restriction] of
    Object.entries(S.restrictions)) {

    if (now >= restriction.until) {

      delete S.restrictions[restrictedRoom];

      S.blocked = S.blocked.filter(
        x => String(x) !== String(restrictedRoom)
      );

      continue;
    }

    const source = rooms.find(
      r => roomNo(r) === String(restrictedRoom)
    );

    if (!source?.occupied_by) continue;

    const occupant = findBookingForOccupant(source, all);

    if (!occupant) {

      log(
        'INSPECTION: room occupied but booking could not be identified:',
        restrictedRoom,
        source.occupied_by
      );

      continue;
    }

    const p = getPrefs(occupant);

    const choices = rooms.filter(r =>
      roomNo(r) !== String(restrictedRoom) &&
      suitableRoom(
        r,
        occupant,
        p,
        rooms,
        all,
        { requireClean: true }
      )
    ).sort((a, b) =>
      (rank[a.type] - rank[b.type]) ||
      (
        Number(a.floor ?? floorOf(a)) -
        Number(b.floor ?? floorOf(b))
      )
    );

    const destination = choices[0];

    if (!destination) {

      log(
        'URGENT INSPECTION MOVE: no suitable clean room currently available for',
        occupant.booking_id,
        'from',
        restrictedRoom
      );

      continue;
    }

    try {

      await api('/assign', {
        booking_id: occupant.booking_id,
        room: destination.room
      });

      occupant.room = roomNo(destination);

      log(
        'INSPECTION MOVE:',
        occupant.booking_id,
        restrictedRoom,
        '->',
        roomNo(destination)
      );

      save();

    } catch (error) {

      log(
        'INSPECTION MOVE FAILED:',
        occupant.booking_id,
        error.message
      );

      throw error;
    }
  }
}


// ---------- MAIN PLANNING ----------

async function plan() {

  const roomResponse = await api('/rooms');

  const rooms = Array.isArray(roomResponse)
    ? roomResponse
    : (roomResponse.rooms ?? []);

  const all = Object.values(S.bookings);

 // First evacuate guests above the permitted floor.
await moveGuestsAboveMaxFloor(rooms, all);

// Then handle individual inspection-room restrictions.
await moveInspectionOccupants(rooms, all);

  // Existing room occupancy from the live API is authoritative.
  // Avoid reassigning guests already recorded as occupying a room.

  const waiting = all

    .filter(b =>
      !b.gone &&
      b.room_type &&
      (b.arrived || b.arrival_time)
    )

    .filter(b => {

    const alreadyInRoom = rooms.some(r => {

    const occupant = String(r.occupied_by ?? '');

    return (
      occupant === String(b.booking_id) ||
      occupant === String(b.guest)
    );
   });

   return !alreadyInRoom;
 })

    .filter(b =>
      b.arrived ||
      (
        mins(b.arrival_time) != null &&
        mins(b.arrival_time) - now <= 30 &&
        mins(b.arrival_time) - now >= 0
      )
    )

    .sort((a, b) =>
      Number(Boolean(b.arrived)) -
      Number(Boolean(a.arrived)) ||

      (mins(a.arrival_time) ?? 99999) -
      (mins(b.arrival_time) ?? 99999) ||

      Number(Boolean(b.step_free)) -
      Number(Boolean(a.step_free))
    );


  // Assign rooms.

  for (const b of waiting) {

    const p = getPrefs(b);

    const eta = b.arrived
      ? now
      : mins(b.arrival_time);

    const candidates = rooms.filter(r =>
      suitableRoom(
        r,
        b,
        p,
        rooms,
        all,
        { requireClean: Boolean(b.arrived) }
      )
    );

    candidates.sort((a, c) => {

      const score = r => {

        const floor = Number(
          r.floor ?? floorOf(r)
        );

        let value =
          (
            (rank[r.type] ?? 1) -
            Math.max(
              rank[b.room_type] ?? 1,
              rank[p.min_type] ?? 0
            )
          ) * 10;

        if (!r.clean) value += 30;

        if (p.high) {
          value += (4 - floor) * 5;
        }

        if (p.low) {
          value += floor * 5;
        }

        if (!p.step_free && !b.step_free && floor === 1) {
          value += 4;
        }

        if (String(b.room) === roomNo(r)) {
          value -= 8;
        }

        if (p.want_rooms?.map(String).includes(roomNo(r))) {
          value -= 30;
        }

        return value;
      };

      return score(a) - score(c);
    });

    if (!candidates.length) {

        log('ROOM ALLOCATION FAILURE:', {
            booking_id: b.booking_id,
            guest: b.guest,
            room_type: b.room_type,
            arrived: b.arrived,
            assigned_room: b.room,
            step_free: b.step_free,
            available_rooms: rooms.map(r => ({
            room: r.room,
            type: r.type,
            clean: r.clean,
            occupied_by: r.occupied_by,
            cleaner_inside: r.cleaner_inside,
            blocked: isBlockedForAllocation(roomNo(r))
            }))
        });

    continue;
}

    const best = candidates[0];

    if (!best) {

      if (
        b.arrived ||
        (eta != null && eta - now <= 30)
      ) {
        log(
          now,
          '!! NO SUITABLE ROOM:',
          b.booking_id,
          b.guest
        );
      }

      continue;
    }

    if (String(b.room ?? '') !== roomNo(best)) {

      try {

        await api('/assign', {
          booking_id: b.booking_id,
          room: best.room
        });

        b.room = roomNo(best);

        save();

      } catch (error) {

        log(
          'ASSIGN FAILED:',
          b.booking_id,
          error.message
        );

        throw error;
      }
    }
  }


  // ---------- CLEANING ----------

  // Restricted inspection rooms MUST still be cleanable.
  // Never clean an occupied room.
  // Respect the two-cleaner limit.

  let freeCleaners = Math.max(
    0,
    Number(S.cleaners) -
    rooms.filter(r => r.cleaner_inside).length
  );

  const allArrivals = all
    .filter(b => !b.gone && b.arrival_time)
    .map(b => mins(b.arrival_time))
    .filter(x => x != null);

  const nextArrival = room => {

    const values = all

      .filter(b =>
        !b.gone &&
        String(b.room ?? '') === room &&
        !b.arrived
      )

      .map(b => mins(b.arrival_time))
      .filter(x => x != null);

    return values.length
      ? Math.min(...values)
      : 99999;
  };

  for (const r of rooms) {

    if (!r.clean && !r.occupied_by) {
      S.dirtySince[roomNo(r)] ??= now;
    }
  }

  const dirty = rooms

    .filter(r =>
      !r.clean &&
      !r.occupied_by &&
      !r.cleaner_inside &&
      now - (S.cleanSent[roomNo(r)] ?? -999) >= 40
    )

    .sort((a, b) => {

      const ar = S.restrictions[roomNo(a)] ? 0 : 1;
      const br = S.restrictions[roomNo(b)] ? 0 : 1;

      return ar - br ||

        nextArrival(roomNo(a)) -
        nextArrival(roomNo(b)) ||

        (S.dirtySince[roomNo(a)] ?? now) -
        (S.dirtySince[roomNo(b)] ?? now);
    });


  for (const r of dirty) {

    if (freeCleaners <= 0) break;

    try {

      await api('/clean', {
        room: r.room
      });

      S.cleanSent[roomNo(r)] = now;

      freeCleaners--;

      save();

    } catch (error) {

      log(
        'CLEAN REQUEST FAILED:',
        roomNo(r),
        error.message
      );

      break;
    }
  }


  // ---------- REPAIRS ----------

  // Keep unresolved jobs queued.
  // Never silently discard them.

  if (
    S.repairs.length &&
    now >= S.repairBusyUntil
  ) {

    S.repairs.sort((a, b) =>
      Number(Boolean(b.urgent)) -
      Number(Boolean(a.urgent))
    );

    const job = S.repairs[0];

    const bookingForJob =
      S.bookings[job.booking_id];

    const room =
      job.room ??
      bookingForJob?.room ??
      rooms.find(r =>
        [
          job.booking_id,
          bookingForJob?.guest
        ].includes(r.occupied_by)
      )?.room;

    if (!room) {

      log(
        'REPAIR WAITING FOR ROOM DETAILS; job retained:',
        job
      );

    } else {

      try {

        await api('/repair', {
          room
        });

        S.repairs.shift();

        S.repairBusyUntil = now + 46;

        save();

      } catch (error) {

        log(
          'REPAIR REQUEST FAILED; job retained:',
          room,
          error.message
        );

        if (error.status === 409) {

          // A conflict may mean a repair is already in progress.

          S.repairBusyUntil = now + 46;

        } else if (error.ambiguousPost) {

          S.uncertainPosts[`repair:${room}`] = {
            at: now,
            reason: error.message
          };

          // Avoid issuing a duplicate after an ambiguous timeout.

          S.repairs.shift();

          S.repairBusyUntil = now + 46;
        }
      }
    }
  }

  save();
}


// ---------- MANUAL CONTROLS ----------

readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity
}).on('line', async line => {

  const [cmd, a, b] = line.trim().split(/\s+/);

  try {

    if (cmd === 'block') {

      if (!S.blocked.map(String).includes(String(a))) {
        S.blocked.push(String(a));
      }

    } else if (cmd === 'unblock') {

      S.blocked = S.blocked.filter(
        x => String(x) !== String(a)
      );

    } else if (cmd === 'cleaners') {

      S.cleaners = Math.max(
        0,
        Math.min(2, Number(a))
      );

    } else if (cmd === 'repair') {

      addRepair({
        room: a,
        urgent: true
      });

    } else if (cmd === 'clean') {

      await api('/clean', {
        room: a
      });

      S.cleanSent[String(a)] = now;

    } else if (cmd === 'assign') {

      await api('/assign', {
        booking_id: a,
        room: b
      });

      booking(a).room = b;

    } else if (cmd === 'status') {

      log('STATE', {
        now,
        cursor: S.cursor,
        repairs: S.repairs,
        restrictions: S.restrictions,
        dirtySince: S.dirtySince
      });

    } else {

      log(
        'commands: block ROOM | unblock ROOM | cleaners N | repair ROOM | clean ROOM | assign BOOKING ROOM | status'
      );

      return;
    }

    save();

    log('ok', line);

  } catch (error) {

    log(
      'manual command failed:',
      error.message
    );
  }
});


// ---------- MAIN LOOP ----------

let reportHour = -1;

for (;;) {

  try {

    const status = await api('/status');


    // Refresh bookings once per hotel hour.

    if (Math.floor(now / 60) !== reportHour) {
      
      await refreshBookings();

      reportHour = Math.floor(now / 60);
      save();
    }


    // ---------- EVENTS ----------

    const eventsResponse = await api(
      `/events?after=${encodeURIComponent(S.cursor)}`
    );

    const events = eventsResponse.events ?? [];

    let pageComplete = true;

    for (const event of events) {

      const eventId = event.event_id == null
        ? null
        : String(event.event_id);

      if (
        eventId &&
        S.processedEvents[eventId]
      ) {
        continue;
      }

      try {

        await handle(event);

        if (eventId) {
          S.processedEvents[eventId] = true;
        }

        save();

      } catch (error) {

        log(
          'EVENT FAILED; cursor will NOT advance beyond this page:',
          event,
          error.message
        );

        pageComplete = false;

        break;
      }
    }


    // Advance the page cursor only when every event
    // in the page was handled.

    if (pageComplete) {

      const next =
        eventsResponse.next ??
        eventsResponse.next_after ??
        eventsResponse.after ??
        events.at(-1)?.event_id;

      if (next != null) {
        S.cursor = next;
      }

      save();
    }


    // Run room allocation, cleaning and repair scheduling.

    await plan();


    if (
      status.finished ||
      status.done ||
      /finished|complete|ended/.test(status.status ?? '')
    ) {
      break;
    }

  } catch (error) {

    log(
      'LOOP ERROR (will retry next cycle):',
      error.message
    );
  }

  await sleep(500);
}


log('Day finished.');

save();

process.exit(0);