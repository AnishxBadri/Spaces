import {
  FUND_MEMBERS,
  FUND_SPACES,
  csv,
  pick,
  pickWeighted,
  seeded,
} from './fund.ts'
import type { Fund, FundDeal, FundMember } from './fund.ts'
import { textPdf } from './sim.ts'
import type { WorldLine } from './sim.ts'

/**
 * The fund's story: what happened on every deal, written once, so that the
 * mail, the calendar, the recordings, the Drive folders, the notes, the
 * tasks, the memos and the feeds are all printed from the same account and
 * cannot disagree.
 *
 * A space comes first: its thesis, the criteria a company must meet and the
 * words it uses. A company's facts are then drawn against its space, so a
 * deal the fund passed on fails one criterion and its close reason is that
 * criterion's sentence. The deal's path follows: who wrote in, who took the
 * call, what was said, what was asked for next, each stage and its day.
 *
 * The old tracker's export says only where each deal ended. The story ends
 * each deal at that stage, so the import and the history agree.
 *
 * `now` is the day the fund moves in. Everything before it is history a
 * mailbox, a calendar, a recorder and a Drive hold. A note, a task and a
 * memo are written in the app, so they are dated `now` and look back.
 *
 * Deterministic per company: a deal's story is seeded by its name, so it is
 * the same story at any fund size. Nothing here is real.
 */

const DAY = 24 * 60 * 60 * 1000
const HALF_HOUR = 30 * 60 * 1000

// ---------------------------------------------------------------------------
// The team
// ---------------------------------------------------------------------------

export type FundRole = {
  readonly title: string
  /** The recorder this member runs in their calls, if any. */
  readonly recorder: 'granola' | 'fathom' | null
}

/** What each member is, by name. Two partners record their calls. */
export const FUND_ROLES: ReadonlyMap<string, FundRole> = new Map([
  ['Arjun Mehta', { title: 'Managing partner', recorder: 'granola' }],
  ['Kabir Rao', { title: 'Partner', recorder: 'fathom' }],
  ['Meera Pillai', { title: 'Principal', recorder: null }],
  ['Dev Sharma', { title: 'Principal', recorder: null }],
  ['Tanvi Kulkarni', { title: 'Associate', recorder: null }],
  ['Rohan Bedi', { title: 'Associate', recorder: null }],
  ['Ishita Menon', { title: 'Analyst', recorder: null }],
  ['Farhan Qureshi', { title: 'Venture partner', recorder: null }],
])

function memberNamed(name: string): FundMember {
  const found = FUND_MEMBERS.find((m) => m.name === name)
  if (found === undefined) throw new Error(`[story] no member ${name}`)
  return found
}

const firstName = (name: string) => name.split(' ').at(0) ?? name

// ---------------------------------------------------------------------------
// Spaces: thesis, criteria, terms, feed
// ---------------------------------------------------------------------------

export type CriterionKey = 'stage' | 'team' | 'buyer' | 'capital' | 'edge'

/** What the fund asks of a company, and what a pass says when it is not met. */
export type Criterion = {
  readonly key: CriterionKey
  readonly wants: string
  readonly fails: string
}

export type GlossaryTerm = {
  readonly name: string
  readonly aliases: ReadonlyArray<string>
  readonly definition: string
}

export type SpaceBrief = {
  readonly space: string
  /** The member who keeps the space: writes its criteria and its memo. */
  readonly lead: FundMember
  readonly thesis: string
  readonly criteria: ReadonlyArray<Criterion>
  /** The criteria as the one text the space's Criteria field holds. */
  readonly criteriaText: string
  /** How the space wants its memos worded: what it asks its members to remember. */
  readonly habit: string
  readonly terms: ReadonlyArray<GlossaryTerm>
  /** The trade publication that covers this space's companies. */
  readonly feed: { readonly name: string; readonly site: string }
  /** What a company that meets the space's own criterion can say. */
  readonly proof: string
  /** What one that does not has to admit. */
  readonly gap: string
}

/** The four criteria every space shares; the fifth is the space's own. */
const SHARED_CRITERIA: ReadonlyArray<Criterion> = [
  {
    key: 'stage',
    wants: 'A first institutional round: pre-seed, seed or Series A.',
    fails: 'The round is past Series A, which is past where we come in.',
  },
  {
    key: 'team',
    wants: 'A founder who has built this kind of thing before.',
    fails: 'Nobody on the team has built this kind of thing before.',
  },
  {
    key: 'buyer',
    wants: 'A named buyer who pays for the problem today.',
    fails: 'No buyer pays for this yet.',
  },
  {
    key: 'capital',
    wants: 'First revenue on less than five million dollars.',
    fails: 'It needs more capital to reach first revenue than we can follow.',
  },
]

type BriefSeed = {
  readonly lead: string
  readonly thesis: string
  readonly wants: string
  readonly fails: string
  readonly proof: string
  readonly gap: string
  readonly terms: ReadonlyArray<GlossaryTerm>
  readonly feed: string
}

const term = (
  name: string,
  definition: string,
  aliases: ReadonlyArray<string> = [],
): GlossaryTerm => ({ name, aliases, definition })

const BRIEF_SEEDS: { readonly [space: string]: BriefSeed } = {
  Space: {
    lead: 'Kabir Rao',
    thesis:
      'Launch got cheap and what flies is still built by hand. We back the parts of a satellite and its ground segment that a small team can make ten times cheaper.',
    wants: 'Flight heritage, or a launch booked inside eighteen months.',
    fails: 'There is no flight heritage and no launch booked.',
    proof: 'The first unit flew on a rideshare mission and is still answering.',
    gap: 'Nothing has flown and no launch is booked.',
    terms: [
      term(
        'EO',
        'Earth observation: imaging the ground from orbit, sold as data or as an answer.',
        ['Earth Observation'],
      ),
      term(
        'SSA',
        'Space situational awareness: tracking what is in orbit and what it may hit.',
        ['Space Situational Awareness'],
      ),
    ],
    feed: 'Orbital Brief',
  },
  Robotics: {
    lead: 'Meera Pillai',
    thesis:
      'Warehouses, farms and hospitals cannot hire. We back robots that do one job well enough to be bought on a payback period.',
    wants: "A unit running unattended at a customer's site.",
    fails: "No unit runs unattended at a customer's site.",
    proof: "Two units have run unattended at a customer's site for a quarter.",
    gap: 'Every unit so far has run with an engineer standing beside it.',
    terms: [
      term(
        'Cobot',
        'A robot arm safe to work beside a person without a cage.',
        ['Cobots'],
      ),
      term('UAV', 'An aircraft with no pilot on board.', ['Drones']),
    ],
    feed: 'The Actuator Weekly',
  },
  Semiconductors: {
    lead: 'Arjun Mehta',
    thesis:
      'India designs a fifth of the world’s chips and owns almost none of them. We back fabless design and the tools around the fab, never the fab.',
    wants:
      'Silicon back from the fab, or a tape-out date with the shuttle paid.',
    fails: 'There is no silicon and no paid tape-out.',
    proof: 'First silicon came back from the shuttle run and boots.',
    gap: 'The design is in simulation and no shuttle is paid for.',
    terms: [
      term('Tape-out', 'The day a finished chip design is sent to the fab.'),
      term(
        'Fabless',
        'A chip company that designs and sells chips and owns no fab.',
      ),
    ],
    feed: 'Die Shrink',
  },
  Quantum: {
    lead: 'Dev Sharma',
    thesis:
      'The computer is a decade out. The sensors, the clocks and the links are not, and they have buyers now.',
    wants: "A device measured outside the founders' own lab.",
    fails: "Nothing has been measured outside the founders' own lab.",
    proof: 'A national lab measured the device and published the numbers.',
    gap: "Every number so far comes from the founders' own bench.",
    terms: [
      term(
        'QKD',
        'Quantum key distribution: sharing an encryption key so that listening in is detectable.',
      ),
      term('Qubit', 'The unit a quantum computer holds its state in.'),
    ],
    feed: 'Coherence Notes',
  },
  Energy: {
    lead: 'Kabir Rao',
    thesis:
      'The grid needs storage that lasts longer than lithium and costs less. We back cells and systems, not project developers.',
    wants: 'A cell or system tested by a third party for a thousand hours.',
    fails: 'No third party has tested it for a thousand hours.',
    proof: 'A third-party lab has run the cell past a thousand hours.',
    gap: 'The longest test is a few hundred hours, in house.',
    terms: [
      term(
        'LDES',
        'Long-duration energy storage: storage that discharges for ten hours or more.',
      ),
      term(
        'BESS',
        'Battery energy storage system: the battery, its inverter and controls as one unit.',
      ),
    ],
    feed: 'Gridline',
  },
  Climate: {
    lead: 'Tanvi Kulkarni',
    thesis:
      'Carbon and water have buyers now, and they are regulated industry. We back what those buyers must measure, capture or save.',
    wants: 'A measured tonne or litre, verified by someone the buyer trusts.',
    fails: 'Nothing it removes or saves has been verified by a third party.',
    proof: 'An accredited verifier signed off the first thousand tonnes.',
    gap: 'The savings are the company’s own estimate.',
    terms: [
      term(
        'MRV',
        'Measurement, reporting and verification of an emissions claim.',
      ),
      term('CCUS', 'Carbon capture, utilisation and storage.'),
    ],
    feed: 'Tonne',
  },
  'Advanced materials': {
    lead: 'Dev Sharma',
    thesis:
      'New materials fail at the pilot line, not in the lab. We back teams that are already making kilograms.',
    wants: 'Material made by the kilogram, not the gram.',
    fails: 'It has only been made by the gram.',
    proof: 'The pilot line makes forty kilograms a week to specification.',
    gap: 'Output so far is grams from a bench reactor.',
    terms: [
      term(
        'Pilot line',
        'A small production line that proves a process before a factory is built.',
      ),
      term(
        'TRL',
        'Technology readiness level, from 1 (an idea) to 9 (in service).',
      ),
    ],
    feed: 'Kilogram',
  },
  Biotech: {
    lead: 'Meera Pillai',
    thesis:
      'Biology with engineering discipline: tools, biomanufacturing and diagnostics. We do not back drug discovery.',
    wants: 'Data from an experiment somebody else ran.',
    fails: "There is no data from outside the founders' own bench.",
    proof:
      'A contract lab repeated the result without the founders in the room.',
    gap: 'Nobody outside the company has repeated the result.',
    terms: [
      term(
        'CDMO',
        'A contract development and manufacturing organisation: makes a biological product for its owner.',
      ),
      term('Titer', 'How much product a culture makes per litre.'),
    ],
    feed: 'Benchside',
  },
  'AI infrastructure': {
    lead: 'Arjun Mehta',
    thesis:
      'Models are rented. The compute, the data pipes and the chips under them are owned, and that is where we invest.',
    wants: 'A workload in production on the product, not a benchmark.',
    fails: 'There are benchmarks and no production workload.',
    proof: 'One customer runs a production workload on it every day.',
    gap: 'The numbers are benchmarks; nobody runs it in production.',
    terms: [
      term('Inference', 'Running a trained model to get an answer.'),
      term('HPC', 'High-performance computing: many machines worked as one.'),
    ],
    feed: 'Rack Unit',
  },
  Defence: {
    lead: 'Kabir Rao',
    thesis:
      'The services now buy from startups, slowly. We back dual-use products that have a civilian buyer first.',
    wants: 'A trial order, or a named user inside a service.',
    fails: 'There is no trial order and no named user inside a service.',
    proof:
      'One service placed a trial order and named the unit that will use it.',
    gap: 'Conversations with the services have not produced an order.',
    terms: [
      term(
        'Dual-use',
        'Sold in the same form to a civilian buyer and to a service.',
      ),
      term(
        'Trial order',
        'A small paid order a service places to test a product in the field.',
      ),
    ],
    feed: 'Forward Edge',
  },
  Mobility: {
    lead: 'Rohan Bedi',
    thesis:
      'An electric drivetrain is a parts business. We back the motor, the controller and the pack, not the vehicle brand.',
    wants: "A part validated on a customer's vehicle.",
    fails: "The part has not been validated on any customer's vehicle.",
    proof: 'A vehicle maker validated the part on its own platform.',
    gap: 'The part has only run on the company’s test rig.',
    terms: [
      term(
        'BMS',
        'Battery management system: the electronics that keep a pack safe and balanced.',
      ),
      term(
        'Powertrain',
        'The motor, its controller and the gearbox that turn stored energy into motion.',
      ),
    ],
    feed: 'Drivetrain Dispatch',
  },
  Manufacturing: {
    lead: 'Tanvi Kulkarni',
    thesis:
      'Indian factories are adding machines faster than people who can run them. We back what lets a line run with fewer skilled hands.',
    wants: 'A line that has run the product for a full shift.',
    fails: 'No line has run it for a full shift.',
    proof: 'A customer’s line ran on it for a full shift without a stop.',
    gap: 'It has run in demonstrations, never through a shift.',
    terms: [
      term(
        'OEE',
        'Overall equipment effectiveness: how much of a machine’s possible output it makes.',
      ),
      term(
        'CNC',
        'Computer numerical control: a machine tool driven by a program.',
      ),
    ],
    feed: 'Shift Report',
  },
}

const slugOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')

/** Every space's brief, in the fund's order. Throws if a space has none. */
export function spaceBriefs(): ReadonlyArray<SpaceBrief> {
  return FUND_SPACES.map((space) => {
    if (!Object.hasOwn(BRIEF_SEEDS, space.name))
      throw new Error(`[story] the space ${space.name} has no brief`)
    const seed = BRIEF_SEEDS[space.name]
    const criteria: ReadonlyArray<Criterion> = [
      ...SHARED_CRITERIA,
      { key: 'edge', wants: seed.wants, fails: seed.fails },
    ]
    return {
      space: space.name,
      lead: memberNamed(seed.lead),
      thesis: seed.thesis,
      criteria,
      criteriaText: criteria.map((c) => c.wants).join(' '),
      habit: `A ${space.name} memo opens with the answer to this: ${seed.wants}`,
      terms: seed.terms,
      feed: {
        name: seed.feed,
        site: `https://${slugOf(seed.feed)}.example`,
      },
      proof: seed.proof,
      gap: seed.gap,
    }
  })
}

// ---------------------------------------------------------------------------
// A company's facts
// ---------------------------------------------------------------------------

export type Round = 'Pre-seed' | 'Seed' | 'Series A' | 'Series B'

/** What is true of a company. The deck, the calls and the memo all say this. */
export type Profile = {
  readonly city: string
  readonly foundedYear: number
  readonly headcount: number
  readonly round: Round
  /** The round's size, in millions of dollars. */
  readonly raising: number
  readonly builtBefore: boolean
  /** The founder's background, as a clause after their name. */
  readonly background: string
  readonly payingBuyers: number
  readonly pilots: number
  /** Who buys, from the company's own description: `utilities`. */
  readonly buyer: string
  /** Millions of dollars to first revenue. */
  readonly toRevenue: number
  readonly edge: boolean
  /** The sentence about the space's own criterion. */
  readonly edgeLine: string
}

/** The criteria a company's facts fail, in the criteria's order. */
export function failedCriteria(profile: Profile): Array<CriterionKey> {
  const failed: Array<CriterionKey> = []
  if (profile.round === 'Series B') failed.push('stage')
  if (!profile.builtBefore) failed.push('team')
  if (profile.payingBuyers === 0) failed.push('buyer')
  if (profile.toRevenue >= 5) failed.push('capital')
  if (!profile.edge) failed.push('edge')
  return failed
}

const CITIES = [
  'Bengaluru',
  'Pune',
  'Hyderabad',
  'Chennai',
  'Ahmedabad',
  'Coimbatore',
  'Thiruvananthapuram',
  'Gurugram',
]

const BUILT_BEFORE = [
  'spent nine years at a national lab building the same thing',
  'ran the hardware team at a supplier that ships this in volume',
  'built and sold an earlier company in the same field',
  'led the programme this product came out of for six years',
]

const NOT_BUILT_BEFORE = [
  'is two years out of college and this is a first company',
  'comes from consulting and has not shipped a product',
  'ran sales at a software company before this',
]

const ROUND_SIZE: { readonly [round in Round]: readonly [number, number] } = {
  'Pre-seed': [0.5, 1.5],
  Seed: [2, 4],
  'Series A': [6, 12],
  'Series B': [20, 40],
}

const oneDecimal = (n: number) => Math.round(n * 10) / 10

function profileOf(
  random: () => number,
  deal: FundDeal,
  brief: SpaceBrief | null,
  fails: CriterionKey | null,
): Profile {
  const round: Round =
    fails === 'stage'
      ? 'Series B'
      : pickWeighted<Round>(random, [
          ['Pre-seed', 3],
          ['Seed', 5],
          ['Series A', 2],
        ])
  const [low, high] = ROUND_SIZE[round]
  const builtBefore = fails !== 'team'
  const payingBuyers = fails === 'buyer' ? 0 : 1 + Math.floor(random() * 4)
  const edge = fails !== 'edge'
  const createdYear = Number(deal.createdIso.slice(0, 4))
  return {
    city: pick(random, CITIES),
    foundedYear: createdYear - 1 - Math.floor(random() * 4),
    headcount:
      round === 'Pre-seed'
        ? 4 + Math.floor(random() * 6)
        : 9 + Math.floor(random() * 40),
    round,
    raising: oneDecimal(low + random() * (high - low)),
    builtBefore,
    background: pick(random, builtBefore ? BUILT_BEFORE : NOT_BUILT_BEFORE),
    payingBuyers,
    pilots: payingBuyers + Math.floor(random() * 3),
    buyer: /\bfor ([a-z -]+)\.$/.exec(deal.description)?.[1] ?? 'industry',
    toRevenue:
      fails === 'capital'
        ? oneDecimal(6 + random() * 9)
        : oneDecimal(0.8 + random() * 3.5),
    edge,
    edgeLine:
      brief === null
        ? 'It sits outside the spaces we keep.'
        : edge
          ? brief.proof
          : brief.gap,
  }
}

// ---------------------------------------------------------------------------
// People around a deal
// ---------------------------------------------------------------------------

export type Person = { readonly name: string; readonly email: string }

export type Contact = Person & {
  readonly role: 'founder' | 'cofounder' | 'referrer' | 'reference'
  /** Where they work, when it is not the company itself. */
  readonly org: string | null
}

/** Who sends the fund its referred deals, by the old tool's source. */
const REFERRERS: { readonly [source: string]: ReadonlyArray<Contact> } = {
  Incubator: [
    ['Sunita Varghese', 'Sangam Labs'],
    ['Imran Sheikh', 'Deccan Foundry'],
    ['Lata Deshpande', 'Kaveri Launchpad'],
  ].map(referrer),
  IB: [
    ['Nikhil Sood', 'Tellus Advisors'],
    ['Priyanka Chawla', 'Marigold Capital Partners'],
  ].map(referrer),
  VC: [
    ['Gautam Nambiar', 'Kestrel Ventures'],
    ['Shreya Dutta', 'Banyan Seed'],
    ['Vivek Anand', 'Third Rail Capital'],
  ].map(referrer),
}

function referrer(pair: ReadonlyArray<string>): Contact {
  const name = pair.at(0) ?? ''
  const org = pair.at(1) ?? ''
  return {
    name,
    email: `${firstName(name).toLowerCase()}@${slugOf(org)}.example`,
    role: 'referrer',
    org,
  }
}

/** The other funds a deal is lost to. */
const OTHER_FUNDS = ['Kestrel Ventures', 'Banyan Seed', 'Third Rail Capital']

const COFOUNDER_FIRST = ['Anika', 'Rahul', 'Zoya', 'Karan', 'Nisha', 'Omar']
const COFOUNDER_LAST = ['Bhatt', 'Saxena', 'Kaul', 'Thomas', 'Gill', 'Mistry']
const REFERENCE_FIRST = [
  'Suresh',
  'Anjali',
  'Mahesh',
  'Rekha',
  'Vinod',
  'Deepa',
]
const REFERENCE_LAST = ['Kamath', 'Sethi', 'Raman', 'Purohit', 'Bose', 'Lal']
/** What a customer's name starts with: `Coromandel Fleet Operators`. */
const BUYER_PLACES = [
  'Coromandel',
  'Sahyadri',
  'Malabar',
  'Vindhya',
  'Kalinga',
  'Marwar',
]

// ---------------------------------------------------------------------------
// Beats: what happened, in order
// ---------------------------------------------------------------------------

export type Attachment = {
  readonly filename: string
  /** The file's text, a line each; the harness prints them as a PDF. */
  readonly lines: ReadonlyArray<string>
}

export type MailBeat = {
  readonly kind: 'mail'
  readonly id: string
  readonly threadId: string
  readonly messageId: string
  readonly at: number
  readonly from: Person
  readonly to: ReadonlyArray<Person>
  readonly cc: ReadonlyArray<Person>
  readonly subject: string
  readonly body: string
  readonly attachments: ReadonlyArray<Attachment>
}

export type MeetingNotes = {
  readonly summary: string
  /** What was agreed to do next, a line each. */
  readonly next: ReadonlyArray<string>
  readonly transcript: ReadonlyArray<{
    readonly speaker: string
    readonly text: string
  }>
}

export type MeetingBeat = {
  readonly kind: 'meeting'
  readonly id: string
  readonly at: number
  readonly minutes: number
  readonly title: string
  readonly organizer: FundMember
  readonly attendees: ReadonlyArray<Person>
  /** Members only: the committee. */
  readonly internal: boolean
  /** After `now`: on the calendar, not yet held. */
  readonly upcoming: boolean
  /** What was said; null for a meeting not yet held. */
  readonly notes: MeetingNotes | null
}

export type StageBeat = {
  readonly kind: 'stage'
  readonly at: number
  /** The old tool's name for the stage. */
  readonly stage: string
}

export type FileBeat = {
  readonly kind: 'file'
  readonly id: string
  readonly at: number
  readonly name: string
  readonly lines: ReadonlyArray<string>
}

export type DecisionBeat = {
  readonly kind: 'decision'
  readonly at: number
  readonly outcome: 'passed' | 'lost' | 'hold' | 'invested'
  /** The criterion a pass or a hold turns on; `fit` is a deal in no space. */
  readonly criterion: CriterionKey | 'fit' | null
  readonly reason: string
}

export type Beat = MailBeat | MeetingBeat | StageBeat | FileBeat | DecisionBeat

/** A note a member writes in the app on the day the fund moves in. */
export type DeskNote = {
  readonly author: FundMember
  readonly title: string
  readonly body: string
}

/** A task a member holds, raised by something on the same deal. */
export type DeskTask = {
  readonly assignee: FundMember
  readonly title: string
  /** `YYYY-MM-DD`. */
  readonly due: string
  /** The meeting or decision that raised it: a beat's id, or `decision`. */
  readonly raisedBy: string
}

export type DealStory = {
  readonly deal: FundDeal
  readonly slug: string
  /** The deal's first space's brief; null for a deal filed nowhere. */
  readonly brief: SpaceBrief | null
  /** The champions, then whoever joined: a partner, an analyst. */
  readonly team: ReadonlyArray<FundMember>
  readonly champion: FundMember
  readonly people: ReadonlyArray<Contact>
  readonly profile: Profile
  readonly beats: ReadonlyArray<Beat>
  /** The Drive folder diligence opened, with the files in `beats`. */
  readonly folder: { readonly id: string; readonly name: string } | null
  readonly note: DeskNote | null
  readonly memo: DeskNote | null
  readonly tasks: ReadonlyArray<DeskTask>
  /** The cheque, in millions of dollars, and the day it was signed. */
  readonly investment: { readonly amount: number; readonly date: string } | null
  /** What the deal's Close reason holds; null on an open deal. */
  readonly closeReason: string | null
}

export type SpaceMemo = {
  readonly space: string
  readonly author: FundMember
  readonly title: string
  readonly body: string
  /** The companies the memo names. */
  readonly names: ReadonlyArray<string>
}

export type FeedItem = {
  readonly title: string
  readonly slug: string
  readonly at: number
  readonly company: string
  readonly summary: string
}

export type SpaceFeed = {
  readonly space: string
  readonly name: string
  readonly site: string
  readonly items: ReadonlyArray<FeedItem>
}

export type Story = {
  readonly now: number
  readonly fund: Fund
  readonly briefs: ReadonlyArray<SpaceBrief>
  readonly deals: ReadonlyArray<DealStory>
  readonly memos: ReadonlyArray<SpaceMemo>
  readonly feeds: ReadonlyArray<SpaceFeed>
}

// ---------------------------------------------------------------------------
// One deal
// ---------------------------------------------------------------------------

/** How far a deal got: 0 arrived, 1 a call, 2 a second meeting, 3 diligence, 4 a term sheet, 5 signed. */
type Level = 0 | 1 | 2 | 3 | 4 | 5

type Ending = 'open' | 'passed' | 'hold' | 'lost' | 'invested'

/** Where the old tool's stage says a deal ended. */
function reach(
  random: () => number,
  stage: string,
): { readonly level: Level; readonly ending: Ending } {
  switch (stage) {
    case 'Rejected':
      return {
        level: pickWeighted<Level>(random, [
          [0, 80],
          [1, 15],
          [2, 5],
        ]),
        ending: 'passed',
      }
    case 'Intro Call':
      return { level: 1, ending: 'open' }
    case 'Evaluation':
      return { level: 2, ending: 'open' }
    case 'Deep Dive':
      return { level: 3, ending: 'open' }
    case 'Termsheet':
      return { level: 4, ending: 'open' }
    case 'Funded':
      return { level: 5, ending: 'invested' }
    case 'On Hold':
      return { level: random() < 0.5 ? 1 : 2, ending: 'hold' }
    case 'Lost to Competition':
      return { level: random() < 0.5 ? 2 : 3, ending: 'lost' }
    default:
      return { level: 0, ending: 'open' }
  }
}

type StepKey =
  | 'arrive'
  | 'reply'
  | 'call1'
  | 'deck'
  | 'call2'
  | 'diligence'
  | 'files'
  | 'reference'
  | 'committee'
  | 'termsheet'
  | 'signed'
  | 'decision'

/** The days a step usually takes after the one before it. */
const GAP: { readonly [step in StepKey]: readonly [number, number] } = {
  arrive: [0, 0],
  reply: [1, 3],
  call1: [4, 9],
  deck: [2, 5],
  call2: [5, 10],
  diligence: [3, 7],
  files: [2, 6],
  reference: [5, 12],
  committee: [8, 16],
  termsheet: [2, 5],
  signed: [20, 35],
  decision: [2, 8],
}

const STEPS_TO: { readonly [level in Level]: ReadonlyArray<StepKey> } = {
  0: ['arrive'],
  1: ['arrive', 'reply', 'call1'],
  2: ['arrive', 'reply', 'call1', 'deck', 'call2'],
  3: [
    'arrive',
    'reply',
    'call1',
    'deck',
    'call2',
    'diligence',
    'files',
    'reference',
  ],
  4: [
    'arrive',
    'reply',
    'call1',
    'deck',
    'call2',
    'diligence',
    'files',
    'reference',
    'committee',
    'termsheet',
  ],
  5: [
    'arrive',
    'reply',
    'call1',
    'deck',
    'call2',
    'diligence',
    'files',
    'reference',
    'committee',
    'termsheet',
    'signed',
  ],
}

/** The step an open deal at this level may still be waiting on. */
const WAITING_ON: { readonly [level in Level]: StepKey | null } = {
  0: null,
  1: 'call1',
  2: 'call2',
  3: 'reference',
  4: null,
  5: null,
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const startOfDay = (ms: number) => Date.parse(`${dayOf(ms)}T00:00:00.000Z`)

const money = (millions: number) => `$${String(millions)}m`

/** `1 paying customer`, `3 paying customers`. */
const counted = (n: number, one: string) =>
  `${String(n)} ${one}${n === 1 ? '' : 's'}`

const person = (who: Person): Person => ({ name: who.name, email: who.email })

function hashOf(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

function dealStory(
  deal: FundDeal,
  briefs: ReadonlyMap<string, SpaceBrief>,
  now: number,
): DealStory {
  const random = seeded(hashOf(deal.company))
  const slug = slugOf(deal.company)
  const brief = briefs.get(deal.spaces.at(0) ?? '') ?? null
  const drawn = reach(random, deal.stage)
  // A deal nobody at the company was ever named on never got past arriving.
  const level: Level = deal.founder === null ? 0 : drawn.level
  const ending = drawn.ending

  // The criterion the deal turns on, then the facts that make it so.
  const turnsOn: CriterionKey | null =
    brief === null
      ? null
      : ending === 'passed'
        ? pickWeighted<CriterionKey>(random, [
            ['stage', 10],
            ['team', 25],
            ['buyer', 30],
            ['capital', 15],
            ['edge', 20],
          ])
        : ending === 'hold'
          ? pick<CriterionKey>(random, ['buyer', 'edge'])
          : null
  const profile = profileOf(random, deal, brief, turnsOn)

  // The team: the champions, a partner from the second meeting, an analyst
  // in diligence.
  const champions = deal.champions.map(memberNamed)
  const champion = champions.at(0) ?? memberNamed('Arjun Mehta')
  const team = [...champions]
  const join = (name: string) => {
    if (!team.some((m) => m.name === name)) team.push(memberNamed(name))
  }
  if (level >= 2)
    join(team.some((m) => m.name === 'Kabir Rao') ? 'Arjun Mehta' : 'Kabir Rao')
  if (level >= 3)
    join(
      team.some((m) => m.name === 'Ishita Menon')
        ? 'Tanvi Kulkarni'
        : 'Ishita Menon',
    )
  const partner = team.find(
    (m) => !champions.includes(m) && FUND_ROLES.get(m.name)?.recorder != null,
  )
  const analyst = level >= 3 ? team.at(-1) : undefined

  // The people outside the fund.
  const people: Array<Contact> = []
  const founder: Contact | null =
    deal.founder === null
      ? null
      : { ...deal.founder, role: 'founder', org: null }
  if (founder !== null) people.push(founder)
  const cofounder: Contact | null =
    level >= 2 && deal.domain !== ''
      ? (() => {
          const name = `${pick(random, COFOUNDER_FIRST)} ${pick(random, COFOUNDER_LAST)}`
          return {
            name,
            email: `${firstName(name).toLowerCase()}.${slug}@${deal.domain}`,
            role: 'cofounder' as const,
            org: null,
          }
        })()
      : null
  if (cofounder !== null) people.push(cofounder)
  const referredBy: Contact | null =
    founder !== null && Object.hasOwn(REFERRERS, deal.source)
      ? pick(random, REFERRERS[deal.source])
      : null
  if (referredBy !== null) people.push(referredBy)
  const reference: Contact | null =
    level >= 3
      ? (() => {
          const name = `${pick(random, REFERENCE_FIRST)} ${pick(random, REFERENCE_LAST)}`
          // A customer of the kind the company says it sells to.
          const org = `${pick(random, BUYER_PLACES)} ${profile.buyer
            .replace(/^the /, '')
            .replace(/\b[a-z]/g, (c) => c.toUpperCase())}`
          return {
            name,
            email: `${firstName(name).toLowerCase()}@${slugOf(org)}.example`,
            role: 'reference' as const,
            org,
          }
        })()
      : null
  if (reference !== null) people.push(reference)

  // The steps, and whether the last one is still ahead.
  const steps: Array<StepKey> = [...STEPS_TO[level]]
  const waitingOn = ending === 'open' ? WAITING_ON[level] : null
  const ahead: StepKey | null =
    waitingOn !== null && random() < 0.45 ? waitingOn : null
  const past = steps.filter((step) => step !== ahead)
  if (ending === 'passed' || ending === 'hold' || ending === 'lost')
    past.push('decision')

  // Each past step's day: its usual gap after the one before, squeezed when
  // the deal is too young for the usual pace, and always before `now`.
  const created = Date.parse(`${deal.createdIso}T00:00:00.000Z`)
  const firstMail =
    deal.firstEmailAt === ''
      ? created
      : Date.parse(
          `${deal.firstEmailAt.split('/').reverse().join('-')}T00:00:00.000Z`,
        )
  const offsets: Array<number> = []
  let total = 0
  for (const step of past) {
    const [low, high] = GAP[step]
    total += low + random() * (high - low)
    offsets.push(total)
  }
  const room = Math.max(0, (startOfDay(now) - DAY - firstMail) / DAY)
  const squeeze = total > room && total > 0 ? room / total : 1
  // A deal still being worked was worked lately. Whatever time is left over
  // it spent waiting in the queue before anyone replied.
  const waited =
    ending === 'open' && level >= 1 ? room - total - (2 + random() * 10) : 0
  if (waited > 0)
    for (let i = 1; i < offsets.length; i++)
      offsets[i] = (offsets.at(i) ?? 0) + waited
  const when = new Map<StepKey, number>()
  let last = 0
  past.forEach((step, index) => {
    const day = firstMail + Math.floor((offsets.at(index) ?? 0) * squeeze) * DAY
    // Office hours, on the half hour; a later step the same day follows on.
    const hour = day + 9 * HALF_HOUR + Math.floor(random() * 16) * HALF_HOUR
    const at = Math.max(hour, last + 2 * HALF_HOUR)
    when.set(step, at)
    last = at
  })
  if (ahead !== null)
    when.set(
      ahead,
      startOfDay(now) +
        (1 + Math.floor(random() * 9)) * DAY +
        (9 + Math.floor(random() * 14)) * HALF_HOUR,
    )
  const time = (step: StepKey): number => {
    const at = when.get(step)
    if (at === undefined) throw new Error(`[story] ${deal.company}: no ${step}`)
    return at
  }
  const has = (step: StepKey) => when.has(step)
  const held = (step: StepKey) => has(step) && step !== ahead

  const beats: Array<Beat> = []
  let mails = 0
  const thread = `t-${slug}`
  const mail = (
    at: number,
    from: Person,
    to: ReadonlyArray<Person>,
    cc: ReadonlyArray<Person>,
    subject: string,
    body: string,
    attachments: ReadonlyArray<Attachment> = [],
  ) => {
    mails++
    beats.push({
      kind: 'mail',
      id: `m-${slug}-${String(mails)}`,
      threadId: thread,
      messageId: `${slug}-${String(mails)}@mail.northlight-story.example`,
      at,
      from: person(from),
      to: to.map(person),
      cc: cc.map(person),
      subject,
      body,
      attachments,
    })
  }
  const facts = [
    `${deal.company} was founded in ${String(profile.foundedYear)} in ${profile.city} and is ${String(profile.headcount)} people.`,
    founder === null ? '' : `${founder.name} ${profile.background}.`,
    profile.payingBuyers === 0
      ? `No customer pays yet; ${counted(profile.pilots, 'unpaid pilot')} with ${profile.buyer}.`
      : `${counted(profile.payingBuyers, 'paying customer')} and ${counted(profile.pilots, 'pilot')}, all ${profile.buyer}.`,
    profile.edgeLine,
    `Raising ${money(profile.raising)} as a ${profile.round} round, with ${money(profile.toRevenue)} needed to reach first revenue.`,
  ].filter((line) => line !== '')
  const deck: Attachment = {
    filename: `${deal.company} deck.pdf`,
    lines: [deal.company, deal.description, ...facts],
  }
  const subject = `${deal.company} and Northlight`
  const criterion =
    turnsOn === null
      ? null
      : (brief?.criteria.find((c) => c.key === turnsOn) ?? null)

  beats.push({ kind: 'stage', at: created, stage: 'Pre Lead' })

  // How it arrived: an introduction, or the founder's own first email.
  if (founder !== null) {
    if (referredBy !== null)
      mail(
        firstMail + 9 * HALF_HOUR,
        referredBy,
        [champion],
        [founder],
        subject,
        `${firstName(champion.name)}, meet ${founder.name} of ${deal.company}, copied here. ${deal.description} They are raising a ${profile.round} round and I think it is one for ${brief?.space ?? 'you'}. I will leave you two to it.\n\n${firstName(referredBy.name)}\n${referredBy.org ?? ''}`,
      )
    else
      mail(
        firstMail + 9 * HALF_HOUR,
        founder,
        [champion],
        [],
        subject,
        deal.source === 'Event'
          ? `Hi ${firstName(champion.name)}, good to meet you at the showcase last week. As promised: ${deal.description} We are raising a ${profile.round} round of ${money(profile.raising)}. Could we find half an hour?\n\n${founder.name}`
          : `Hi ${firstName(champion.name)}, I am ${founder.name}, founder of ${deal.company}. ${deal.description} We are raising a ${profile.round} round of ${money(profile.raising)} and Northlight's work in ${brief?.space ?? 'deep tech'} is why I am writing. Could we find half an hour?\n\n${founder.name}`,
      )
  }

  const attendeesOf = (
    members: ReadonlyArray<FundMember>,
    outside: ReadonlyArray<Contact | null>,
  ): Array<Person> => [
    ...members.map(person),
    ...outside.flatMap((c) => (c === null ? [] : [person(c)])),
  ]
  const meeting = (
    step: StepKey,
    key: string,
    title: string,
    minutes: number,
    attendees: ReadonlyArray<Person>,
    notes: MeetingNotes,
    internal = false,
  ) => {
    const upcoming = step === ahead
    beats.push({
      kind: 'meeting',
      id: `evt-${slug}-${key}`,
      at: time(step),
      minutes,
      title,
      organizer: champion,
      attendees,
      internal,
      upcoming,
      notes: upcoming ? null : notes,
    })
  }

  if (founder !== null && has('reply')) {
    beats.push({ kind: 'stage', at: time('reply'), stage: 'Intro Call' })
    mail(
      time('reply'),
      champion,
      [founder],
      [],
      `Re: ${subject}`,
      `Hi ${firstName(founder.name)}, ${waited > 14 ? 'apologies for the slow reply' : 'thanks for writing'}. Yes, let us talk. I have sent an invite for a first call; move it if the time is wrong.\n\n${firstName(champion.name)}`,
    )
  }
  if (founder !== null && has('call1'))
    meeting(
      'call1',
      'intro',
      `${deal.company} intro call`,
      30,
      attendeesOf(champions, [founder]),
      {
        summary: `First call with ${founder.name} of ${deal.company}. ${facts.join(' ')}`,
        next: [
          `${firstName(founder.name)} to send the deck and the cap table.`,
          `${firstName(champion.name)} to check it against the ${brief?.space ?? 'fund'} criteria.`,
        ],
        transcript: [
          {
            speaker: champion.name,
            text: `Tell me what ${deal.company} does and who buys it.`,
          },
          {
            speaker: founder.name,
            text: `${deal.description} ${facts.at(2) ?? ''}`,
          },
          { speaker: champion.name, text: 'And the round?' },
          { speaker: founder.name, text: facts.at(-1) ?? '' },
        ],
      },
    )
  if (founder !== null && has('deck')) {
    beats.push({ kind: 'stage', at: time('deck'), stage: 'Evaluation' })
    mail(
      time('deck'),
      founder,
      [champion],
      cofounder === null ? [] : [cofounder],
      `Re: ${subject}`,
      `Hi ${firstName(champion.name)}, the deck is attached, as promised on the call.${cofounder === null ? '' : ` I have copied ${cofounder.name}, my co-founder, who will join the next conversation.`}\n\n${firstName(founder.name)}`,
      [deck],
    )
  }
  if (founder !== null && has('call2'))
    meeting(
      'call2',
      'second',
      `${deal.company} second meeting`,
      45,
      attendeesOf(partner === undefined ? champions : [...champions, partner], [
        founder,
        cofounder,
      ]),
      {
        summary: `Second meeting on ${deal.company}${partner === undefined ? '' : `, with ${partner.name} joining`}. Went through the deck. ${profile.edgeLine} ${facts.at(2) ?? ''}`,
        next: [
          `${firstName(champion.name)} to say whether ${deal.company} goes to diligence.`,
        ],
        transcript: [
          {
            speaker: (partner ?? champion).name,
            text: `What would a buyer say about you if we called one?`,
          },
          { speaker: founder.name, text: facts.at(2) ?? '' },
          { speaker: (cofounder ?? founder).name, text: profile.edgeLine },
        ],
      },
    )

  let folder: DealStory['folder'] = null
  if (founder !== null && has('diligence')) {
    beats.push({ kind: 'stage', at: time('diligence'), stage: 'Deep Dive' })
    folder = { id: `folder-${slug}`, name: deal.company }
    mail(
      time('diligence'),
      champion,
      [founder],
      team.filter((m) => m !== champion),
      `${deal.company}: diligence list`,
      `Hi ${firstName(founder.name)}, we would like to take ${deal.company} into diligence. We need the financial model, a technical note on the product and one customer we can call. ${analyst === undefined ? '' : `${analyst.name}, copied, will run the list.`}\n\n${firstName(champion.name)}`,
    )
  }
  if (folder !== null && has('files')) {
    const at = time('files')
    const file = (key: string, name: string, lines: ReadonlyArray<string>) =>
      beats.push({ kind: 'file', id: `file-${slug}-${key}`, at, name, lines })
    file('deck', deck.filename, deck.lines)
    file('model', `${deal.company} financial model.pdf`, [
      `${deal.company} financial model`,
      `Round: ${profile.round}, ${money(profile.raising)}.`,
      `Capital to first revenue: ${money(profile.toRevenue)}.`,
      `Headcount today: ${String(profile.headcount)}.`,
    ])
    file('technical', `${deal.company} technical note.pdf`, [
      `${deal.company} technical note`,
      deal.description,
      profile.edgeLine,
    ])
  }
  if (founder !== null && reference !== null && has('reference'))
    meeting(
      'reference',
      'reference',
      `Reference call: ${deal.company} with ${reference.name}`,
      30,
      attendeesOf(analyst === undefined ? [champion] : [champion, analyst], [
        reference,
      ]),
      {
        summary: `Reference call on ${deal.company} with ${reference.name}, a customer. They pay for it and would buy more. ${profile.edgeLine}`,
        next: [
          `${firstName(champion.name)} to draft the ${deal.company} memo.`,
        ],
        transcript: [
          {
            speaker: champion.name,
            text: `How did ${deal.company} come to you, and do you pay for it?`,
          },
          {
            speaker: reference.name,
            text: `We ran a pilot and then signed. They have told us about ${counted(profile.payingBuyers, 'paying account')}.`,
          },
        ],
      },
    )
  if (has('committee')) {
    const committee = FUND_MEMBERS.filter(
      (m) =>
        team.includes(m) ||
        ['Managing partner', 'Partner', 'Venture partner'].includes(
          FUND_ROLES.get(m.name)?.title ?? '',
        ),
    )
    beats.push({ kind: 'stage', at: time('committee'), stage: 'Termsheet' })
    meeting(
      'committee',
      'committee',
      `Investment committee: ${deal.company}`,
      60,
      committee.map(person),
      {
        summary: `Committee on ${deal.company}. ${firstName(champion.name)} presented the memo. It meets all five ${brief?.space ?? 'fund'} criteria. Agreed to offer a term sheet.`,
        next: [`${firstName(champion.name)} to send the term sheet.`],
        transcript: [
          {
            speaker: champion.name,
            text: `${deal.company} meets the criteria. ${profile.edgeLine}`,
          },
          {
            speaker: 'Arjun Mehta',
            text: 'Then we offer. Send the term sheet this week.',
          },
        ],
      },
      true,
    )
  }
  const cheque = oneDecimal(Math.min(2, Math.max(0.5, profile.raising * 0.2)))
  if (founder !== null && has('termsheet'))
    mail(
      time('termsheet'),
      champion,
      [founder],
      team.filter((m) => m !== champion),
      `${deal.company}: term sheet`,
      `Hi ${firstName(founder.name)}, the committee met and we would like to invest ${money(cheque)} in the ${profile.round} round. The term sheet is attached.\n\n${firstName(champion.name)}`,
      [
        {
          filename: `${deal.company} term sheet.pdf`,
          lines: [
            `Term sheet: ${deal.company}`,
            `Northlight Ventures invests ${money(cheque)} in the ${profile.round} round of ${money(profile.raising)}.`,
          ],
        },
      ],
    )

  let investment: DealStory['investment'] = null
  let closeReason: string | null = null
  if (founder !== null && has('signed')) {
    const at = time('signed')
    beats.push({ kind: 'stage', at, stage: 'Funded' })
    mail(
      at,
      founder,
      [champion],
      team.filter((m) => m !== champion),
      `Re: ${deal.company}: term sheet`,
      `Signed and attached. Glad to have Northlight in.\n\n${firstName(founder.name)}`,
    )
    investment = { amount: cheque, date: dayOf(at) }
    closeReason = `Invested ${money(cheque)} in the ${profile.round} round.`
    beats.push({
      kind: 'decision',
      at,
      outcome: 'invested',
      criterion: null,
      reason: closeReason,
    })
    // An update each quarter since.
    for (let q = at + 90 * DAY, n = 1; q < now - DAY; q += 90 * DAY, n++)
      mail(
        q,
        founder,
        [champion],
        team.filter((m) => m !== champion),
        `${deal.company} update ${String(n)}`,
        `Quarterly update ${String(n)} from ${deal.company}. ${counted(profile.payingBuyers + n, 'paying customer')} now, team of ${String(profile.headcount + 3 * n)}.\n\n${firstName(founder.name)}`,
      )
  }

  if (has('decision')) {
    const at = time('decision')
    if (ending === 'passed') {
      const fact =
        turnsOn === 'stage'
          ? `They are raising ${money(profile.raising)} as a ${profile.round} round.`
          : turnsOn === 'team'
            ? `${founder?.name ?? 'The founder'} ${profile.background}.`
            : turnsOn === 'buyer'
              ? `${counted(profile.pilots, 'unpaid pilot')} and no paying customer.`
              : turnsOn === 'capital'
                ? `They need ${money(profile.toRevenue)} to reach first revenue.`
                : profile.edgeLine
      closeReason =
        criterion === null
          ? 'It sits outside the spaces we invest in.'
          : `${criterion.fails} ${fact}`
      beats.push({ kind: 'stage', at, stage: 'Rejected' })
      beats.push({
        kind: 'decision',
        at,
        outcome: 'passed',
        criterion: criterion === null ? 'fit' : criterion.key,
        reason: closeReason,
      })
      if (founder !== null)
        mail(
          at,
          champion,
          [founder],
          [],
          `Re: ${subject}`,
          `Hi ${firstName(founder.name)}, thank you for the time. We are going to pass. ${closeReason} If that changes, write to me.\n\n${firstName(champion.name)}`,
        )
    } else if (ending === 'hold') {
      closeReason =
        criterion === null
          ? 'Too early for us. Revisit after the next round.'
          : `Too early. ${criterion.fails} Revisit when this is true: ${criterion.wants}`
      beats.push({ kind: 'stage', at, stage: 'On Hold' })
      beats.push({
        kind: 'decision',
        at,
        outcome: 'hold',
        criterion: criterion?.key ?? null,
        reason: closeReason,
      })
      if (founder !== null)
        mail(
          at,
          champion,
          [founder],
          [],
          `Re: ${subject}`,
          `Hi ${firstName(founder.name)}, not now, and not a no. ${closeReason}\n\n${firstName(champion.name)}`,
        )
    } else {
      const other = pick(random, OTHER_FUNDS)
      closeReason = `Lost to ${other}, who closed the round before our committee met.`
      beats.push({ kind: 'stage', at, stage: 'Lost to Competition' })
      beats.push({
        kind: 'decision',
        at,
        outcome: 'lost',
        criterion: null,
        reason: closeReason,
      })
      if (founder !== null)
        mail(
          at,
          founder,
          [champion],
          [],
          `Re: ${subject}`,
          `Hi ${firstName(champion.name)}, I wanted you to hear it from me: we have closed the round with ${other}. They moved in a week. Thank you for the time you put in.\n\n${firstName(founder.name)}`,
        )
    }
  }
  // A deal the tool holds at a stage the story could not walk to (no founder
  // was ever named) still ends where the export says it did.
  const reached = beats.filter((b) => b.kind === 'stage').at(-1)
  if (reached?.kind === 'stage' && reached.stage !== deal.stage)
    beats.push({
      kind: 'stage',
      at: Math.max(last, created) + HALF_HOUR,
      stage: deal.stage,
    })

  beats.sort((a, b) => a.at - b.at)

  // What the team writes on the day the fund moves in.
  const meetings = beats.filter((b): b is MeetingBeat => b.kind === 'meeting')
  const lastHeld = meetings.filter((m) => !m.upcoming).at(-1)
  const next = meetings.find((m) => m.upcoming)
  const today = dayOf(now)
  const dueAfter = (from: number, days: number) => {
    // A promise made long ago is overdue by now, by a few days at most.
    const due = from + days * DAY
    return dayOf(
      Math.max(due, startOfDay(now) - (1 + Math.floor(random() * 5)) * DAY),
    )
  }
  const tasks: Array<DeskTask> = []
  const live = ending === 'open' && level >= 1
  if (live && next !== undefined)
    tasks.push({
      assignee: champion,
      title:
        level >= 3
          ? `Prepare the questions for ${reference?.name ?? 'the reference'} on ${deal.company}`
          : `Read up on ${deal.company} before the ${level === 1 ? 'intro call' : 'second meeting'}`,
      due: dayOf(next.at - DAY),
      raisedBy: next.id,
    })
  if (live && lastHeld !== undefined) {
    if (level === 1 && held('call1'))
      tasks.push({
        assignee: champion,
        title: `Chase ${firstName(founder?.name ?? 'the founder')} for the ${deal.company} deck`,
        due: dueAfter(lastHeld.at, 5),
        raisedBy: lastHeld.id,
      })
    if (level === 2 && held('call2'))
      tasks.push({
        assignee: champion,
        title: `Decide whether ${deal.company} goes to diligence`,
        due: dueAfter(lastHeld.at, 5),
        raisedBy: lastHeld.id,
      })
    if (level === 3) {
      tasks.push({
        assignee: champion,
        title: `Draft the ${deal.company} memo`,
        due: dueAfter(lastHeld.at, 10),
        raisedBy: lastHeld.id,
      })
      if (analyst !== undefined)
        tasks.push({
          assignee: analyst,
          title: `Check the ${deal.company} model against its ${money(profile.toRevenue)} to first revenue`,
          due: dueAfter(lastHeld.at, 7),
          raisedBy: lastHeld.id,
        })
    }
    if (level === 4)
      tasks.push({
        assignee: champion,
        title: `Get the signed ${deal.company} term sheet back`,
        due: dueAfter(lastHeld.at, 14),
        raisedBy: lastHeld.id,
      })
  }
  if (ending === 'hold' && has('decision'))
    tasks.push({
      assignee: champion,
      title: `Revisit ${deal.company}`,
      due: dayOf(
        Math.max(time('decision'), now) +
          (60 + Math.floor(random() * 90)) * DAY,
      ),
      raisedBy: 'decision',
    })
  if (ending === 'invested')
    tasks.push({
      assignee: champion,
      title: `Ask ${deal.company} for the next quarterly update`,
      due: dayOf(now + (10 + Math.floor(random() * 50)) * DAY),
      raisedBy: 'decision',
    })

  const note: DeskNote | null =
    lastHeld === undefined ||
    !(live || ending === 'hold' || ending === 'invested')
      ? null
      : {
          author: champion,
          title: `Where ${deal.company} stands`,
          body: [
            `${deal.company}: ${deal.description}`,
            facts.join(' '),
            `Last conversation: ${lastHeld.title}, ${dayOf(lastHeld.at)}.`,
            closeReason ?? '',
            tasks.length === 0
              ? ''
              : `Next: ${tasks.map((t) => `${t.title} (${firstName(t.assignee.name)}, by ${t.due})`).join('; ')}.`,
            `Written ${today}.`,
          ]
            .filter((line) => line !== '')
            .join('\n\n'),
        }
  const memo: DeskNote | null =
    level < 3 || brief === null || ending === 'lost'
      ? null
      : {
          author: champion,
          title: `${deal.company} investment memo`,
          body: [
            `# ${deal.company}`,
            deal.description,
            `## Why it belongs in ${brief.space}`,
            brief.thesis,
            `## Against the criteria`,
            ...brief.criteria.map(
              (c, index) =>
                `${String(index + 1)}. ${c.wants} ${
                  c.key === 'stage'
                    ? `A ${profile.round} round of ${money(profile.raising)}.`
                    : c.key === 'team'
                      ? `${founder?.name ?? 'The founder'} ${profile.background}.`
                      : c.key === 'buyer'
                        ? `${counted(profile.payingBuyers, 'paying customer')}, all ${profile.buyer}.`
                        : c.key === 'capital'
                          ? `${money(profile.toRevenue)} to first revenue.`
                          : profile.edgeLine
                }`,
            ),
            `## The ask`,
            `${money(cheque)} of a ${money(profile.raising)} ${profile.round} round.`,
          ].join('\n\n'),
        }

  return {
    deal,
    slug,
    brief,
    team,
    champion,
    people,
    profile,
    beats,
    folder,
    note,
    memo,
    tasks,
    investment,
    closeReason,
  }
}

// ---------------------------------------------------------------------------
// The whole fund
// ---------------------------------------------------------------------------

/** The fund's story as of `now`, the day it moves in. */
export function buildStory(fund: Fund, now: number): Story {
  const briefs = spaceBriefs()
  const bySpace = new Map(briefs.map((brief) => [brief.space, brief]))
  const deals = fund.deals.map((deal) => dealStory(deal, bySpace, now))

  // A space's memo: its thesis, then the companies it is watching by name.
  const memos = briefs.map((brief): SpaceMemo => {
    const own = deals.filter((d) => d.brief === brief)
    const invested = own.filter((d) => d.investment !== null)
    const working = own.filter(
      (d) =>
        d.investment === null &&
        d.folder !== null &&
        d.beats.every((b) => b.kind !== 'decision' || b.outcome === 'invested'),
    )
    const names = [...invested, ...working].map((d) => d.deal.company)
    return {
      space: brief.space,
      author: brief.lead,
      title: `${brief.space}: what we are looking for`,
      body: [
        brief.thesis,
        `What a company has to show us:\n${brief.criteria
          .map((c, index) => `${String(index + 1)}. ${c.wants}`)
          .join('\n')}`,
        invested.length === 0
          ? 'We have not invested in this space yet.'
          : `In the portfolio: ${invested.map((d) => d.deal.company).join(', ')}.`,
        working.length === 0
          ? 'Nothing is in diligence here today.'
          : `In diligence: ${working.map((d) => d.deal.company).join(', ')}.`,
      ].join('\n\n'),
      names,
    }
  })

  // A space's trade publication writes about the companies the space holds.
  const feeds = briefs.map((brief): SpaceFeed => {
    const items = deals
      .filter((d) => d.brief === brief && d.folder !== null)
      .flatMap((d): Array<FeedItem> => {
        const opened = d.beats.find(
          (b) => b.kind === 'stage' && b.stage === 'Deep Dive',
        )
        const out: Array<FeedItem> = []
        if (opened !== undefined)
          out.push({
            title: `${d.deal.company} signs a new customer`,
            slug: `${d.slug}-customer`,
            at: opened.at - 6 * DAY,
            company: d.deal.company,
            summary: `${d.deal.company} of ${d.profile.city} now has ${counted(d.profile.payingBuyers, 'paying customer')}, all ${d.profile.buyer}. ${d.deal.description}`,
          })
        if (d.investment !== null)
          out.push({
            title: `${d.deal.company} raises ${money(d.profile.raising)} ${d.profile.round}`,
            slug: `${d.slug}-round`,
            at: Date.parse(`${d.investment.date}T06:00:00.000Z`) + 3 * DAY,
            company: d.deal.company,
            summary: `${d.deal.company} has closed a ${d.profile.round} round of ${money(d.profile.raising)}. Northlight Ventures took part.`,
          })
        // And what its latest update to the fund said, a few weeks on.
        const updates = d.beats.filter(
          (b) =>
            b.kind === 'mail' &&
            b.subject.startsWith(`${d.deal.company} update`),
        ).length
        if (updates > 0)
          out.push({
            title: `${d.deal.company} passes ${counted(d.profile.payingBuyers + updates, 'paying customer')}`,
            slug: `${d.slug}-customers-${String(updates)}`,
            at: startOfDay(now) - (3 + (hashOf(d.slug) % 40)) * DAY,
            company: d.deal.company,
            summary: `${d.deal.company} now has ${counted(d.profile.payingBuyers + updates, 'paying customer')}, all ${d.profile.buyer}, and a team of ${String(d.profile.headcount + 3 * updates)}.`,
          })
        return out
      })
      .filter((item) => item.at < now)
      .sort((a, b) => b.at - a.at)
    return {
      space: brief.space,
      name: brief.feed.name,
      site: brief.feed.site,
      items,
    }
  })

  return { now, fund, briefs, deals, memos, feeds }
}

// ---------------------------------------------------------------------------
// The story's own rules
// ---------------------------------------------------------------------------

/**
 * Every way the story disagrees with itself; empty when it holds together.
 * A journey reads the app against the story, so the story is checked first.
 */
export function checkStory(story: Story): Array<string> {
  const wrong: Array<string> = []
  const members = new Set(FUND_MEMBERS.map((m) => m.email))
  for (const d of story.deals) {
    const say = (what: string) => wrong.push(`${d.deal.company}: ${what}`)
    const known = new Set([
      ...d.team.map((m) => m.email),
      ...d.people.map((p) => p.email),
    ])
    const team = new Set(d.team.map((m) => m.email))

    // The path ends where the export says the deal ended.
    const stages = d.beats.filter((b) => b.kind === 'stage')
    const reached = stages.at(-1)
    if (reached?.kind !== 'stage' || reached.stage !== d.deal.stage)
      say(
        `the story ends at ${reached?.kind === 'stage' ? reached.stage : 'no stage'}, the export at ${d.deal.stage}`,
      )

    // In order, inside the deal's life, and nothing after it closed.
    const created = Date.parse(`${d.deal.createdIso}T00:00:00.000Z`)
    const closed = d.beats.find(
      (b) =>
        b.kind === 'decision' &&
        b.outcome !== 'hold' &&
        b.outcome !== 'invested',
    )
    let before = 0
    for (const b of d.beats) {
      if (b.at < before) say(`a ${b.kind} is out of order`)
      before = b.at
      if (b.at < created) say(`a ${b.kind} is dated before the deal existed`)
      const ahead = b.kind === 'meeting' && b.upcoming
      if (ahead !== b.at > story.now)
        say(`a ${b.kind} on ${dayOf(b.at)} is on the wrong side of today`)
      if (closed !== undefined && b.at > closed.at)
        say(`a ${b.kind} is dated after the deal closed`)
    }

    for (const b of d.beats) {
      if (b.kind === 'meeting') {
        for (const a of b.attendees)
          if (!known.has(a.email) && !(b.internal && members.has(a.email)))
            say(`${a.email} is at "${b.title}" and is nobody on the deal`)
        if (!b.attendees.some((a) => team.has(a.email)))
          say(`"${b.title}" has nobody from the deal's team`)
        if (b.internal !== b.attendees.every((a) => members.has(a.email)))
          say(
            `"${b.title}" is ${b.internal ? '' : 'not '}marked internal and its attendees say otherwise`,
          )
        if (b.upcoming !== (b.notes === null))
          say(`"${b.title}" has notes before it is held, or none after`)
      }
      if (b.kind === 'mail') {
        const on = [b.from, ...b.to, ...b.cc]
        for (const p of on)
          if (!known.has(p.email))
            say(`${p.email} is on "${b.subject}" and is nobody on the deal`)
        if (!on.some((p) => team.has(p.email)))
          say(`"${b.subject}" reaches nobody on the deal's team`)
      }
    }

    // The facts and the outcome agree.
    const failed = failedCriteria(d.profile)
    const decision = d.beats.find((b) => b.kind === 'decision')
    if (decision?.kind === 'decision') {
      if (decision.outcome === 'passed' || decision.outcome === 'hold') {
        if (d.brief === null) {
          if (decision.criterion !== 'fit' && decision.outcome === 'passed')
            say('a deal in no space was passed on a space criterion')
        } else if (failed.length !== 1 || failed.at(0) !== decision.criterion)
          say(
            `closed on ${String(decision.criterion)} and its facts fail ${failed.join(', ') || 'nothing'}`,
          )
        if (
          d.brief !== null &&
          !d.brief.criteria.some((c) => c.key === decision.criterion)
        )
          say(`closed on a criterion its space does not hold`)
      } else if (d.brief !== null && failed.length > 0)
        say(`${decision.outcome} and its facts fail ${failed.join(', ')}`)
      if (d.closeReason !== decision.reason)
        say('the close reason is not the decision')
    } else if (d.brief !== null && failed.length > 0)
      say(`open and its facts fail ${failed.join(', ')}`)

    // Tasks belong to the team and follow what raised them.
    for (const t of d.tasks) {
      if (!team.has(t.assignee.email))
        say(
          `the task "${t.title}" is ${t.assignee.name}'s, who is not on the deal`,
        )
      const raised =
        t.raisedBy === 'decision'
          ? decision
          : d.beats.find((b) => b.kind === 'meeting' && b.id === t.raisedBy)
      if (raised === undefined)
        say(`the task "${t.title}" was raised by nothing`)
      else if (
        raised.kind === 'meeting' && raised.upcoming
          ? t.due > dayOf(raised.at)
          : t.due < dayOf(raised.at)
      )
        say(
          `the task "${t.title}" is due ${t.due}, on the wrong side of what raised it`,
        )
    }

    // Diligence is what opens a folder and earns a memo.
    const inDiligence = stages.some((b) => b.stage === 'Deep Dive')
    if (inDiligence !== (d.folder !== null))
      say('the Drive folder and the diligence stage disagree')
    if (d.beats.some((b) => b.kind === 'file') && d.folder === null)
      say('a file with no folder')
    if (d.memo !== null && !inDiligence) say('a memo before diligence')
    if ((d.investment !== null) !== (d.deal.stage === 'Funded'))
      say('the investment and the Funded stage disagree')
  }

  // A space's memo and feed are about its own companies.
  const spaceOf = new Map(
    story.deals.map((d) => [d.deal.company, d.brief?.space ?? null]),
  )
  for (const memo of story.memos)
    for (const name of memo.names)
      if (spaceOf.get(name) !== memo.space)
        wrong.push(`${memo.space} memo names ${name}, which is filed elsewhere`)
  for (const feed of story.feeds)
    for (const item of feed.items)
      if (spaceOf.get(item.company) !== feed.space)
        wrong.push(
          `${feed.name} covers ${item.company}, which is filed elsewhere`,
        )

  // The two who carry the most deals also sit in the most meetings.
  const seats = new Map<string, number>()
  for (const d of story.deals)
    for (const b of d.beats)
      if (b.kind === 'meeting')
        for (const a of b.attendees)
          if (members.has(a.email))
            seats.set(a.email, (seats.get(a.email) ?? 0) + 1)
  const busiest = [...seats].sort((a, b) => b[1] - a[1]).slice(0, 2)
  const heaviest = [...FUND_MEMBERS]
    .sort((a, b) => b.load - a.load)
    .slice(0, 2)
    .map((m) => m.email)
  for (const [email] of busiest)
    if (!heaviest.includes(email))
      wrong.push(
        `${email} sits in the most meetings and does not carry the most deals`,
      )

  return wrong
}

// ---------------------------------------------------------------------------
// The story as the outside services hold it
// ---------------------------------------------------------------------------

/** The recorder folder a member shares with the workspace. */
export const STORY_RECORDER_FOLDER = 'fld_deals'

/** The Drive folder every deal's folder sits in. */
export const STORY_DRIVE_ROOT = { id: 'folder-northlight-deals', name: 'Deals' }

/** What one member's accounts hold of the story. */
export type MemberWorld = {
  readonly lines: ReadonlyArray<WorldLine>
  /** The mail in their mailbox, sent and received, oldest first. */
  readonly mails: ReadonlyArray<MailBeat>
  /** The meetings on their calendar, held and to come. */
  readonly meetings: ReadonlyArray<MeetingBeat>
  /** The held meetings their recorder wrote up. */
  readonly recorded: ReadonlyArray<MeetingBeat>
}

const address = (who: Person) => `${who.name} <${who.email}>`

/** A recorder's write-up, as the markdown both recorders hand over. */
export function recordedSummary(meeting: MeetingBeat): string {
  if (meeting.notes === null) return ''
  return [
    `## ${meeting.title}`,
    meeting.notes.summary,
    '### Next steps',
    ...meeting.notes.next.map((line) => `- ${line}`),
  ].join('\n')
}

/**
 * The world lines for what `member`'s mailbox, calendar and recorder hold
 * from `since` on: the mail they sent or were sent, the meetings they are
 * invited to, and a recording of each one they held, if they record.
 */
export function memberWorld(
  story: Story,
  member: FundMember,
  since: number,
): MemberWorld {
  const lines: Array<WorldLine> = []
  const mails: Array<MailBeat> = []
  const meetings: Array<MeetingBeat> = []
  const recorded: Array<MeetingBeat> = []
  const recorder = FUND_ROLES.get(member.name)?.recorder ?? null
  const mailbox = member.email.split('@').at(0) ?? 'member'
  const beats = story.deals
    .flatMap((d) => d.beats)
    .filter((b) => b.at >= since)
    .sort((a, b) => a.at - b.at)
  for (const beat of beats) {
    if (beat.kind === 'mail') {
      const on = [beat.from, ...beat.to, ...beat.cc]
      if (!on.some((p) => p.email === member.email)) continue
      mails.push(beat)
      // One message, a copy in each holder's mailbox under that mailbox's
      // own id, as Gmail keeps it.
      lines.push({
        provider: 'gmail',
        op: 'deliver',
        account: member.email,
        message: {
          id: `${beat.id}-${mailbox}`,
          threadId: `${beat.threadId}-${mailbox}`,
          labelIds: [beat.from.email === member.email ? 'SENT' : 'INBOX'],
          receivedAt: beat.at,
          messageId: beat.messageId,
          from: address(beat.from),
          to: beat.to.map(address),
          ...(beat.cc.length === 0 ? {} : { cc: beat.cc.map(address) }),
          subject: beat.subject,
          body: beat.body,
          ...(beat.attachments.length === 0
            ? {}
            : {
                attachments: beat.attachments.map((file) => ({
                  filename: file.filename,
                  mime: 'application/pdf',
                  content: textPdf(file.lines),
                })),
              }),
        },
      })
    }
    if (beat.kind !== 'meeting') continue
    if (!beat.attendees.some((p) => p.email === member.email)) continue
    meetings.push(beat)
    const start = new Date(beat.at).toISOString()
    const end = new Date(beat.at + beat.minutes * 60_000).toISOString()
    lines.push({
      provider: 'calendar',
      op: 'put',
      account: member.email,
      event: {
        id: beat.id,
        iCalUID: `${beat.id}@google.com`,
        status: 'confirmed',
        summary: beat.title,
        start: { dateTime: start },
        end: { dateTime: end },
        organizer: {
          email: beat.organizer.email,
          ...(beat.organizer.email === member.email ? { self: true } : {}),
        },
        attendees: beat.attendees.map((p) => ({
          email: p.email,
          displayName: p.name,
          responseStatus: 'accepted',
          ...(p.email === member.email ? { self: true } : {}),
          ...(p.email === beat.organizer.email ? { organizer: true } : {}),
        })),
      },
    })
    if (beat.notes === null || recorder === null) continue
    recorded.push(beat)
    if (recorder === 'granola')
      lines.push({
        provider: 'granola',
        op: 'put',
        note: {
          id: `not_${beat.id}`,
          title: beat.title,
          createdAt: start,
          updatedAt: end,
          deletedAt: null,
          folderIds: [STORY_RECORDER_FOLDER],
          calendarEvent: { calendarEventId: beat.id, start, end },
          attendees: beat.attendees.map((p) => ({
            email: p.email,
            name: p.name,
          })),
          summary: recordedSummary(beat),
          privateNotes: '',
          transcript: beat.notes.transcript,
        },
      })
    else
      lines.push({
        provider: 'fathom',
        op: 'put',
        meeting: {
          recordingId: hashOf(beat.id) % 2_000_000_000,
          title: beat.title,
          createdAt: end,
          scheduledStart: start,
          scheduledEnd: end,
          recordingStart: start,
          recordingEnd: end,
          invitees: beat.attendees.map((p) => ({
            name: p.name,
            email: p.email,
          })),
          recordedBy: { name: member.name, email: member.email, team: null },
          transcript: beat.notes.transcript.map((line, index) => ({
            speaker: line.speaker,
            text: line.text,
            timestamp: `00:0${String(index % 10)}:00`,
          })),
          summary: recordedSummary(beat),
          actionItems: beat.notes.next.map((description) => ({
            description,
            timestamp: '00:20:00',
          })),
          highlights: [],
        },
      })
  }
  return { lines, mails, meetings, recorded }
}

/** The world lines for the deals' Drive folders: one folder a deal, its files inside. */
export function driveWorld(
  deals: ReadonlyArray<DealStory>,
): ReadonlyArray<WorldLine> {
  const lines: Array<WorldLine> = [
    {
      provider: 'drive',
      op: 'add',
      item: { kind: 'folder', ...STORY_DRIVE_ROOT, parentId: 'root' },
    },
  ]
  for (const d of deals) {
    if (d.folder === null) continue
    lines.push({
      provider: 'drive',
      op: 'add',
      item: {
        kind: 'folder',
        id: d.folder.id,
        name: d.folder.name,
        parentId: STORY_DRIVE_ROOT.id,
      },
    })
    for (const beat of d.beats)
      if (beat.kind === 'file')
        lines.push({
          provider: 'drive',
          op: 'add',
          item: {
            kind: 'file',
            id: beat.id,
            name: beat.name,
            parentId: d.folder.id,
            mime: 'application/pdf',
            content: textPdf(beat.lines),
          },
        })
  }
  return lines
}

/** `DD/MM/YYYY`, the old tool's way. */
const dayFirst = (ms: number) => dayOf(ms).split('-').reverse().join('/')

/**
 * The old tool's export with what the story knows of each deal's end: the
 * day it closed and why. The columns before those two are the export's own.
 */
export function storyExport(story: Story): string {
  return csv([
    [
      'Company Name',
      'Website',
      'Description',
      'Stage',
      'Champion',
      'Source',
      'Industry',
      'Created At',
      'First Email Date',
      'Founder Name',
      'Founder Email',
      'Closed At',
      'Reason',
    ],
    ...story.deals.map((d) => {
      const decision = d.beats.find((b) => b.kind === 'decision')
      return [
        d.deal.company,
        d.deal.domain === '' ? '' : `https://${d.deal.domain}`,
        d.deal.description,
        d.deal.stage,
        d.deal.champions.join(', '),
        d.deal.source,
        d.deal.labels.join(', '),
        d.deal.createdAt,
        d.deal.firstEmailAt,
        d.deal.founder?.name ?? '',
        d.deal.founder?.email ?? '',
        decision === undefined ? '' : dayFirst(decision.at),
        d.closeReason ?? '',
      ]
    }),
  ])
}

/** A feed as its site serves it: the home page that points at it, and the RSS. */
export function feedWorld(
  feed: SpaceFeed,
  items: ReadonlyArray<FeedItem> = feed.items,
): ReadonlyArray<WorldLine> {
  const escape = (text: string) =>
    text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const rss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${escape(feed.name)}</title>
    <link>${feed.site}</link>
    <description>What is being built in ${escape(feed.space)}.</description>${items
      .map(
        (item) => `
    <item>
      <title>${escape(item.title)}</title>
      <link>${feed.site}/${item.slug}</link>
      <guid>${feed.site}/${item.slug}</guid>
      <pubDate>${new Date(item.at).toUTCString()}</pubDate>
      <description>${escape(item.summary)}</description>
    </item>`,
      )
      .join('')}
  </channel>
</rss>`
  return [
    {
      provider: 'web',
      op: 'page',
      url: `${feed.site}/`,
      body: `<!doctype html><html><head><title>${escape(feed.name)}</title>
        <link rel="alternate" type="application/rss+xml" title="${escape(feed.name)}" href="${feed.site}/feed.xml">
        </head><body><h1>${escape(feed.name)}</h1></body></html>`,
    },
    {
      provider: 'web',
      op: 'page',
      url: `${feed.site}/feed.xml`,
      contentType: 'application/rss+xml; charset=utf-8',
      body: rss,
    },
  ]
}
