import type { Owner } from './admin.ts'
import { SIM_OWNER } from './sim.ts'

/**
 * The invented fund: Northlight Ventures, a deep-tech fund whose three years
 * of deal flow sit in an old tracker's export. Nothing here is real. The
 * shape is what a real export of that size looks like, because the mess is
 * the point: most deals rejected, two people carrying two thirds of them,
 * sector labels typed by hand for years, stages and sources named the old
 * tool's way, dates day-first, a second sheet of bare startup names that
 * overlaps the first.
 *
 * Deterministic: the same seed gives the same fund, so a count asserted on a
 * page is a count this file can say in advance.
 */

/** A small seeded generator (mulberry32); `Math.random` would change the fund each run. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export type Weighted<T> = ReadonlyArray<readonly [T, number]>

export function pickWeighted<T>(random: () => number, options: Weighted<T>): T {
  const total = options.reduce((sum, [, weight]) => sum + weight, 0)
  let at = random() * total
  for (const [value, weight] of options) {
    at -= weight
    if (at < 0) return value
  }
  const last = options.at(-1)
  if (last === undefined) throw new Error('[fund] nothing to pick from')
  return last[0]
}

export function pick<T>(random: () => number, options: ReadonlyArray<T>): T {
  const value = options.at(Math.floor(random() * options.length))
  if (value === undefined) throw new Error('[fund] nothing to pick from')
  return value
}

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

export type FundMember = Owner & {
  readonly role: 'admin' | 'member'
  /** Their share of the deals they champion. */
  readonly load: number
}

const member = (name: string, role: 'admin' | 'member', load: number) => ({
  workspace: SIM_OWNER.workspace,
  name,
  email: `${name.split(' ').at(0)?.toLowerCase() ?? 'member'}@northlight.example`,
  password: 'northlight simulation',
  role,
  load,
})

/**
 * The team. The owner is the admin; the second carries the most deals, and
 * together the first two champion two thirds of everything.
 */
export const FUND_MEMBERS: ReadonlyArray<FundMember> = [
  { ...SIM_OWNER, role: 'admin', load: 28 },
  member('Kabir Rao', 'member', 39),
  member('Meera Pillai', 'member', 11),
  member('Dev Sharma', 'member', 8),
  member('Tanvi Kulkarni', 'member', 6),
  member('Rohan Bedi', 'member', 4),
  member('Ishita Menon', 'member', 3),
  member('Farhan Qureshi', 'member', 1),
]

const FIRST_NAMES = [
  'Aditi',
  'Bharat',
  'Charu',
  'Darshan',
  'Esha',
  'Gautam',
  'Harini',
  'Imran',
  'Jaya',
  'Kunal',
  'Lata',
  'Manav',
  'Nisha',
  'Omkar',
  'Pooja',
  'Rahul',
  'Sneha',
  'Tarun',
  'Uma',
  'Varun',
  'Yamini',
  'Zubin',
  'Anika',
  'Bhavesh',
  'Chitra',
  'Dinesh',
  'Ekta',
  'Girish',
  'Hema',
  'Irfan',
  'Jyoti',
  'Kiran',
  'Leela',
  'Mohan',
  'Nandini',
  'Prakash',
  'Ritu',
  'Suresh',
  'Tulsi',
  'Vikram',
]

const LAST_NAMES = [
  'Agarwal',
  'Bose',
  'Chawla',
  'Desai',
  'Fernandes',
  'Gokhale',
  'Hegde',
  'Iyer',
  'Joshi',
  'Kapoor',
  'Lal',
  'Mathur',
  'Nair',
  'Oberoi',
  'Patil',
  'Reddy',
  'Saxena',
  'Thakur',
  'Verma',
  'Acharya',
  'Bhatt',
  'Chopra',
  'Dutta',
  'Gill',
  'Hussain',
  'Jain',
  'Khanna',
  'Mehra',
  'Naidu',
  'Pandey',
  'Rao',
  'Sethi',
  'Tiwari',
  'Upadhyay',
  'Wadhwa',
  'Yadav',
  'Zaveri',
  'Banerjee',
  'Chatterjee',
  'Dhillon',
]

// ---------------------------------------------------------------------------
// Spaces and the labels that fold into them
// ---------------------------------------------------------------------------

export type FundSpace = {
  readonly name: string
  /** What people typed in the old tool's Industry field over three years. */
  readonly labels: ReadonlyArray<string>
  /** How often a deal lands here. */
  readonly weight: number
  readonly things: ReadonlyArray<string>
}

/**
 * A dozen spaces a deep-tech fund would keep, each with the spellings, near
 * synonyms and sub-sectors its deals were labelled with. The import's job is
 * to fold the second into the first.
 */
export const FUND_SPACES: ReadonlyArray<FundSpace> = [
  {
    name: 'Space',
    weight: 9,
    labels: [
      'Space',
      'Spacetech',
      'Space Tech',
      'space-tech',
      'SpaceTech',
      'Satellites',
      'Launch',
      'Earth Observation',
      'EO',
      'In-orbit Services',
      'Space Situational Awareness',
      'Satcom',
    ],
    things: [
      'small-satellite buses',
      'hyperspectral earth observation',
      'reusable upper stages',
      'in-orbit refuelling',
    ],
  },
  {
    name: 'Robotics',
    weight: 10,
    labels: [
      'Robotics',
      'Robots',
      'robotics',
      'Industrial Robotics',
      'Humanoids',
      'Cobots',
      'Warehouse Automation',
      'Drones',
      'UAV',
      'Autonomous Systems',
      'Robotics & Automation',
      'Robotic Arms',
    ],
    things: [
      'warehouse picking arms',
      'inspection drones',
      'surgical robots',
      'autonomous tractors',
    ],
  },
  {
    name: 'Semiconductors',
    weight: 9,
    labels: [
      'Semiconductors',
      'Semiconductor',
      'Semis',
      'Chips',
      'Chip Design',
      'Fabless',
      'EDA',
      'Photonics',
      'Silicon Photonics',
      'RISC-V',
      'Compound Semiconductors',
      'GaN',
      'Packaging',
    ],
    things: [
      'RISC-V edge processors',
      'GaN power devices',
      'photonic interconnects',
      'chip verification tools',
    ],
  },
  {
    name: 'Quantum',
    weight: 4,
    labels: [
      'Quantum',
      'Quantum Computing',
      'quantum',
      'Quantum Sensing',
      'QKD',
      'Quantum Communication',
      'Quantum Hardware',
      'Post-quantum Crypto',
    ],
    things: [
      'trapped-ion processors',
      'quantum key distribution links',
      'diamond magnetometers',
      'error-correction firmware',
    ],
  },
  {
    name: 'Energy',
    weight: 12,
    labels: [
      'Energy',
      'Clean Energy',
      'Cleantech',
      'CleanTech',
      'Clean Tech',
      'Batteries',
      'Battery',
      'Energy Storage',
      'Hydrogen',
      'Green Hydrogen',
      'Solar',
      'Nuclear',
      'Fusion',
      'Grid',
      'EV Charging',
      'Electrolysers',
      'Electrolyzers',
    ],
    things: [
      'sodium-ion cells',
      'alkaline electrolysers',
      'grid-scale flow batteries',
      'perovskite tandem modules',
    ],
  },
  {
    name: 'Climate',
    weight: 7,
    labels: [
      'Climate',
      'Climate Tech',
      'ClimateTech',
      'Carbon Capture',
      'CCUS',
      'Carbon Removal',
      'Sustainability',
      'Circular Economy',
      'Waste',
      'Water',
      'Water Tech',
    ],
    things: [
      'direct air capture sorbents',
      'industrial heat pumps',
      'membrane desalination',
      'battery recycling',
    ],
  },
  {
    name: 'Advanced materials',
    weight: 6,
    labels: [
      'Advanced Materials',
      'Materials',
      'Material Science',
      'Materials Science',
      'Composites',
      'Nanomaterials',
      'Graphene',
      'Specialty Chemicals',
      'Chemicals',
      'Coatings',
    ],
    things: [
      'graphene heat spreaders',
      'ceramic matrix composites',
      'bio-based polymers',
      'anti-corrosion coatings',
    ],
  },
  {
    name: 'Biotech',
    weight: 11,
    labels: [
      'Biotech',
      'BioTech',
      'Biotechnology',
      'Life Sciences',
      'Lifesciences',
      'Synthetic Biology',
      'Synbio',
      'Drug Discovery',
      'Therapeutics',
      'Diagnostics',
      'Medical Devices',
      'MedTech',
      'Medtech',
      'Healthtech',
      'Health Tech',
      'Genomics',
    ],
    things: [
      'cell-free protein synthesis',
      'point-of-care diagnostics',
      'gene therapy vectors',
      'implantable sensors',
    ],
  },
  {
    name: 'AI infrastructure',
    weight: 12,
    labels: [
      'AI',
      'AI Infra',
      'AI Infrastructure',
      'Artificial Intelligence',
      'AI/ML',
      'ML',
      'Machine Learning',
      'Deep Learning',
      'GenAI',
      'Gen AI',
      'LLM',
      'Edge AI',
      'Computer Vision',
      'Data Infrastructure',
      'Developer Tools',
      'DevTools',
    ],
    things: [
      'inference accelerators',
      'model evaluation tooling',
      'vector databases',
      'on-device vision models',
    ],
  },
  {
    name: 'Defence',
    weight: 5,
    labels: [
      'Defence',
      'Defense',
      'Defence Tech',
      'DefenceTech',
      'Dual Use',
      'Dual-use',
      'Aerospace',
      'Aerospace & Defence',
      'Cybersecurity',
      'Cyber Security',
      'Security',
    ],
    things: [
      'counter-drone radar',
      'secure tactical radios',
      'loitering munitions guidance',
      'undersea sensing',
    ],
  },
  {
    name: 'Mobility',
    weight: 6,
    labels: [
      'Mobility',
      'EV',
      'Electric Vehicles',
      'EVs',
      'Automotive',
      'Auto Tech',
      'Autonomous Driving',
      'ADAS',
      'eVTOL',
      'Aviation',
      'Logistics',
      'Supply Chain',
    ],
    things: [
      'electric two-wheeler powertrains',
      'lidar for trucks',
      'eVTOL flight controllers',
      'fleet telematics',
    ],
  },
  {
    name: 'Manufacturing',
    weight: 7,
    labels: [
      'Manufacturing',
      'Advanced Manufacturing',
      'Industry 4.0',
      'Industrial',
      'Industrial IoT',
      'IIoT',
      'IoT',
      '3D Printing',
      'Additive Manufacturing',
      'Hardware',
      'Deep Tech',
      'Deeptech',
      'DeepTech',
      'Agritech',
      'AgriTech',
      'Food Tech',
      'Foodtech',
    ],
    things: [
      'metal additive printers',
      'machine-health sensors',
      'precision fermentation',
      'factory scheduling software',
    ],
  },
]

// ---------------------------------------------------------------------------
// The old tool's vocabulary
// ---------------------------------------------------------------------------

/** The old tool's stages, most to least common, as a real funnel is. */
export const FUND_STAGES: Weighted<string> = [
  ['Rejected', 1404],
  ['Pre Lead', 550],
  ['Intro Call', 78],
  ['Evaluation', 52],
  ['Deep Dive', 27],
  ['On Hold', 14],
  ['Lost to Competition', 9],
  ['Funded', 5],
  ['Termsheet', 2],
]

/**
 * The app's stage for each of the old tool's: what the operator picks in the
 * mapping step's value panel for each old stage that does not read as one of
 * the app's options by itself.
 */
export const FUND_STAGE_IN_APP: ReadonlyMap<
  string,
  { readonly label: string; readonly id: string }
> = new Map([
  ['Rejected', { label: 'Passed', id: 'passed' }],
  ['Pre Lead', { label: 'Pre-lead', id: 'pre_lead' }],
  ['Intro Call', { label: 'Screening', id: 'screening' }],
  ['Evaluation', { label: 'Meeting', id: 'meeting' }],
  ['Deep Dive', { label: 'Diligence', id: 'diligence' }],
  ['On Hold', { label: 'Early — revisit', id: 'early_revisit' }],
  ['Lost to Competition', { label: 'Lost', id: 'lost' }],
  ['Funded', { label: 'Invested', id: 'invested' }],
  ['Termsheet', { label: 'Term sheet', id: 'term_sheet' }],
])

export const FUND_SOURCES: Weighted<string> = [
  ['Proprietary', 62],
  ['Incubator', 14],
  ['IB', 10],
  ['Event', 8],
  ['VC', 6],
]

/** Deals created per month from the first month on: a trickle, then the fund in full flow with two spikes. */
const MONTHLY = [
  2, 3, 2, 4, 3, 5, 4, 6, 5, 8, 9, 12, 14, 52, 61, 74, 198, 83, 69, 92, 77, 66,
  104, 88, 71, 95, 203, 81, 76, 63, 58, 91, 84, 70, 53,
]

/**
 * How old a deal at each of the old tool's stages has to be: nobody reaches
 * diligence in a week.
 */
const YOUNGEST: { readonly [stage: string]: number } = {
  Rejected: 5,
  'Pre Lead': 0,
  'Intro Call': 7,
  Evaluation: 21,
  'Deep Dive': 45,
  'On Hold': 30,
  'Lost to Competition': 45,
  Termsheet: 70,
  Funded: 110,
}

const NAME_HEADS = [
  'Helio',
  'Tide',
  'Quanta',
  'Vero',
  'Lumen',
  'Kine',
  'Ferro',
  'Cryo',
  'Nimba',
  'Orbi',
  'Sila',
  'Tessa',
  'Zephyr',
  'Myco',
  'Pyro',
  'Litho',
  'Opti',
  'Radi',
  'Sono',
  'Vibra',
  'Xeno',
  'Agni',
  'Vayu',
  'Dhruva',
  'Kaveri',
  'Meru',
  'Nila',
  'Akasha',
  'Bhumi',
  'Garuda',
  'Tapti',
  'Varuna',
  'Indra',
  'Soma',
  'Ushas',
  'Rudra',
  'Tvasta',
  'Aruna',
  'Mitra',
  'Pavana',
  'Sindhu',
  'Kosi',
  'Narma',
  'Chenab',
  'Beas',
  'Ravi',
  'Zanskar',
  'Malwa',
  'Konkan',
  'Deccan',
  'Kutch',
  'Nilgiri',
  'Aravalli',
  'Vindhya',
  'Satpura',
]

const NAME_TAILS = [
  'forge',
  'works',
  'dyne',
  'grid',
  'loop',
  'core',
  'wave',
  'mesh',
  'flux',
  'nest',
  'scale',
  'shift',
  'spark',
  'stack',
  'tronics',
  'matter',
  'orbit',
  'field',
  'cell',
  'fab',
  'lane',
  'mint',
  'node',
  'pulse',
  'ray',
  'sense',
  'span',
  'stream',
  'vault',
  'wing',
  'yard',
  'arc',
  'beam',
  'cast',
  'dock',
  'gen',
  'kraft',
  'lith',
  'morph',
  'phase',
  'quill',
  'rise',
  'sync',
  'tide',
  'vane',
  'weld',
  'zone',
]

/** Company names another journey in the same workspace uses. */
const TAKEN_ELSEWHERE: ReadonlySet<string> = new Set([
  'Helioforge',
  'Malwaforge',
  'Vayusense',
])

const VERBS = ['Builds', 'Makes', 'Designs', 'Develops', 'Sells']

/** Who buys what each space's companies make. */
const SPACE_BUYERS: { readonly [space: string]: ReadonlyArray<string> } = {
  Space: [
    'for satellite operators',
    'for launch providers',
    'for defence agencies',
    'for earth-observation analysts',
  ],
  Robotics: [
    'for warehouse operators',
    'for hospitals',
    'for large farms',
    'for contract manufacturers',
  ],
  Semiconductors: [
    'for chip designers',
    'for tier-one suppliers',
    'for data-centre operators',
    'for electronics makers',
  ],
  Quantum: [
    'for research labs',
    'for telecom operators',
    'for defence agencies',
    'for banks',
  ],
  Energy: [
    'for utilities',
    'for grid operators',
    'for solar developers',
    'for heavy industry',
  ],
  Climate: [
    'for cement makers',
    'for steel plants',
    'for municipal utilities',
    'for chemical plants',
  ],
  'Advanced materials': [
    'for aerospace suppliers',
    'for electronics makers',
    'for automotive suppliers',
    'for packaging makers',
  ],
  Biotech: [
    'for contract research labs',
    'for hospitals',
    'for biomanufacturers',
    'for diagnostics chains',
  ],
  'AI infrastructure': [
    'for data-centre operators',
    'for chip designers',
    'for enterprise software teams',
    'for device makers',
  ],
  Defence: [
    'for defence primes',
    'for the armed services',
    'for coast guards',
    'for border agencies',
  ],
  Mobility: [
    'for vehicle makers',
    'for fleet operators',
    'for tier-one suppliers',
    'for bus operators',
  ],
  Manufacturing: [
    'for contract manufacturers',
    'for tier-one suppliers',
    'for machine shops',
    'for process plants',
  ],
}
const BUYERS = [
  'for utilities',
  'for tier-one suppliers',
  'for hospitals',
  'for defence primes',
  'for contract manufacturers',
  'for research labs',
  'for fleet operators',
  'for chip designers',
]

// ---------------------------------------------------------------------------
// The fund
// ---------------------------------------------------------------------------

export type FundDeal = {
  readonly company: string
  /** Empty when the old tool never had a website for it. */
  readonly domain: string
  readonly description: string
  readonly stage: string
  /** One member's name, or two joined with a comma. */
  readonly champions: ReadonlyArray<string>
  readonly source: string
  /** The labels as typed; empty when the field was left blank. */
  readonly labels: ReadonlyArray<string>
  /** The spaces those labels fold into. */
  readonly spaces: ReadonlyArray<string>
  /** `DD/MM/YYYY`, the old tool's way. */
  readonly createdAt: string
  readonly createdIso: string
  /** Empty on the two thirds of deals that never had a tracked email. */
  readonly firstEmailAt: string
  readonly founder: { readonly name: string; readonly email: string } | null
}

export type Fund = {
  readonly deals: ReadonlyArray<FundDeal>
  /** The old tool's export. */
  readonly dealsCsv: string
  /**
   * The export after the operator's workarounds, for the deals pass: a deal
   * name beside the company and the spaces already folded. The stages and
   * the champions' names are the old tool's.
   */
  readonly dealsSheetCsv: string
  /** The founders as a sheet of people, one row per deal that names one. */
  readonly peopleCsv: string
  /** The second sheet: startup names kept beside the tool, some of them already in it. */
  readonly namesCsv: string
  readonly names: ReadonlyArray<{
    readonly name: string
    readonly sector: string
    readonly alreadyADeal: boolean
  }>
  readonly expected: {
    readonly byStage: ReadonlyMap<string, number>
    /** Deals per stage, by the app's option id. */
    readonly byAppStage: ReadonlyMap<string, number>
    /**
     * Deals per owner's address: the champion, on the deals that name one.
     * The owner field takes one member, so a deal naming two skips the cell
     * and takes the owner's default, the member who ran the import: the
     * admin.
     */
    readonly byOwner: ReadonlyMap<string, number>
    readonly founders: number
    readonly byChampion: ReadonlyMap<string, number>
    readonly bySpace: ReadonlyMap<string, number>
    readonly distinctLabels: number
    readonly blankLabels: number
    readonly multiLabel: number
    readonly twoChampions: number
    readonly noDomain: number
  }
}

export function csv(rows: ReadonlyArray<ReadonlyArray<string>>): string {
  const cell = (value: string) =>
    /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
  return `${rows.map((row) => row.map(cell).join(',')).join('\n')}\n`
}

const tally = (values: ReadonlyArray<string>): Map<string, number> => {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return counts
}

/** Every pairing of the two lists, in an order the seed fixes. */
function shuffledPairs(
  random: () => number,
  heads: ReadonlyArray<string>,
  tails: ReadonlyArray<string>,
  join: string,
): Array<string> {
  const names = heads.flatMap((head) =>
    tails.map((tail) => `${head}${join}${tail}`),
  )
  for (let i = names.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const a = names.at(i)
    const b = names.at(j)
    if (a === undefined || b === undefined) continue
    names[i] = b
    names[j] = a
  }
  return names
}

/**
 * The fund at `deals` deals (the full export's size by default), with the
 * stage, champion, source, label and date proportions held whatever the size.
 * Its three years end on `now`, so the dates move with the day it is built
 * and every count stays what the seed makes it.
 */
export function buildFund(
  options: {
    readonly deals?: number
    readonly seed?: number
    /** The day the export was taken, epoch ms: today when absent. */
    readonly now?: number
  } = {},
): Fund {
  const size = options.deals ?? 2141
  const random = seeded(options.seed ?? 20231201)
  const DAY = 24 * 60 * 60 * 1000
  const today = Date.parse(
    `${new Date(options.now ?? Date.now()).toISOString().slice(0, 10)}T00:00:00.000Z`,
  )
  // The last of the fund's months is this one, so the newest deals are days
  // old whenever the fund is built.
  const thisMonth = new Date(today)
  const firstMonth = new Date(
    Date.UTC(
      thisMonth.getUTCFullYear(),
      thisMonth.getUTCMonth() - (MONTHLY.length - 1),
      1,
    ),
  )
  const dayFirst = (ms: number) => {
    const [year, month, day] = new Date(ms)
      .toISOString()
      .slice(0, 10)
      .split('-')
    return `${day}/${month}/${year}`
  }
  // Less the names other journeys give their own companies, so every row
  // of the export is a company the workspace has not met.
  const names = shuffledPairs(random, NAME_HEADS, NAME_TAILS, '').filter(
    (name) => !TAKEN_ELSEWHERE.has(name),
  )
  const founderNames = shuffledPairs(random, FIRST_NAMES, LAST_NAMES, ' ')
  const founders: Array<string> = []
  if (size + 200 > names.length)
    throw new Error(`[fund] at most ${names.length - 200} deals`)

  const months: Weighted<number> = MONTHLY.map((n, index) => [index, n])
  const spaceWeights: Weighted<FundSpace> = FUND_SPACES.map((space) => [
    space,
    space.weight,
  ])
  const champions: Weighted<string> = FUND_MEMBERS.map((m) => [m.name, m.load])

  const deals: Array<FundDeal> = []
  for (let i = 0; i < size; i++) {
    const company = names.at(i) ?? `Company ${i}`
    const space = pickWeighted(random, spaceWeights)

    // One in forty left the field blank; one in six typed two or three labels,
    // the second often from a neighbouring space.
    const roll = random()
    const picked: Array<{ label: string; space: string }> = []
    if (roll >= 0.025) {
      picked.push({ label: pick(random, space.labels), space: space.name })
      if (roll > 0.83) {
        const other =
          random() < 0.5 ? space : pickWeighted(random, spaceWeights)
        picked.push({ label: pick(random, other.labels), space: other.name })
        if (roll > 0.97) {
          const third = pickWeighted(random, spaceWeights)
          picked.push({ label: pick(random, third.labels), space: third.name })
        }
      }
    }
    const labels = [...new Set(picked.map((p) => p.label))]
    const spaces = [...new Set(picked.map((p) => p.space))]

    const first = pickWeighted(random, champions)
    const second = random() < 0.05 ? pickWeighted(random, champions) : first
    const championNames = second === first ? [first] : [first, second]

    const month = pickWeighted(random, months)
    const day = Math.floor(random() * 28)
    // A deal the team worked has a website and a founder on file: the old
    // tool was filled in by the first call. And it is old enough to have
    // got where it is.
    const stage = pickWeighted(random, FUND_STAGES)
    const worked = stage !== 'Rejected' && stage !== 'Pre Lead'
    const drawn =
      Date.UTC(
        firstMonth.getUTCFullYear(),
        firstMonth.getUTCMonth() + month,
        1,
      ) +
      day * DAY
    const youngest = today - ((YOUNGEST[stage] ?? 0) + (day % 14)) * DAY
    const created = Math.min(drawn, youngest)
    const createdIso = new Date(created).toISOString().slice(0, 10)

    const domainDrawn = random() >= 0.15
    const hasDomain = domainDrawn || worked
    const domain = hasDomain ? `${company.toLowerCase()}.example` : ''
    const founderDrawn = random() < 0.7
    const hasFounder = hasDomain && (founderDrawn || worked)
    // A founder's name is their own, but one in a hundred shares it with
    // somebody else's founder, as happens.
    const shared = founders.length > 0 && random() < 0.01
    const founderName = shared
      ? pick(random, founders)
      : (founderNames.at(founders.length % founderNames.length) ?? 'A Founder')
    if (hasFounder && !shared) founders.push(founderName)
    const founderFirst = founderName.split(' ').at(0) ?? 'founder'

    // A tracked first email on about a third of the deals, a few days in
    // and never later than the day the export was taken.
    const emailed = Math.min(
      created + Math.floor(random() * 6) * DAY,
      Math.max(created, today - DAY),
    )
    const firstEmailAt = random() < 0.35 ? dayFirst(emailed) : ''

    deals.push({
      company,
      domain,
      description:
        random() < 0.988
          ? `${pick(random, VERBS)} ${pick(random, space.things)} ${pick(random, Object.hasOwn(SPACE_BUYERS, space.name) ? SPACE_BUYERS[space.name] : BUYERS)}.`
          : '',
      stage,
      champions: championNames,
      source: pickWeighted(random, FUND_SOURCES),
      labels,
      spaces,
      createdAt: dayFirst(created),
      createdIso,
      firstEmailAt,
      founder: hasFounder
        ? {
            name: founderName,
            email: `${founderFirst.toLowerCase()}@${domain}`,
          }
        : null,
    })
  }
  const dealsCsv = csv([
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
    ],
    ...deals.map((d) => [
      d.company,
      d.domain === '' ? '' : `https://${d.domain}`,
      d.description,
      d.stage,
      d.champions.join(', '),
      d.source,
      d.labels.join(', '),
      d.createdAt,
      d.firstEmailAt,
      d.founder?.name ?? '',
      d.founder?.email ?? '',
    ]),
  ])

  const emailOf = new Map(FUND_MEMBERS.map((m) => [m.name, m.email]))
  const owner = (deal: FundDeal) =>
    deal.champions.length === 1
      ? (emailOf.get(deal.champions.at(0) ?? '') ?? '')
      : SIM_OWNER.email
  const dealsSheetCsv = csv([
    ['Deal', 'Company', 'Stage', 'Owner', 'Spaces'],
    ...deals.map((d) => [
      d.company,
      d.company,
      d.stage,
      d.champions.join(', '),
      d.spaces.join(', '),
    ]),
  ])
  const peopleCsv = csv([
    ['Founder Name', 'Founder Email', 'Company Name'],
    ...deals.flatMap((d) =>
      d.founder === null ? [] : [[d.founder.name, d.founder.email, d.company]],
    ),
  ])

  // The side sheet: two in five are deals already, written the way a person
  // retypes a name (a legal suffix, another case); the rest the tool never saw.
  const sheet: Array<{ name: string; sector: string; alreadyADeal: boolean }> =
    []
  const sheetSize = Math.max(10, Math.round(size * 0.14))
  for (let i = 0; i < sheetSize; i++) {
    const known = random() < 0.4
    const deal = known ? deals.at(Math.floor(random() * deals.length)) : null
    const base = deal?.company ?? names.at(size + i) ?? `Startup ${i}`
    const retyped = pickWeighted<string>(random, [
      [base, 5],
      [`${base} Pvt Ltd`, 2],
      [base.toUpperCase(), 1],
      [`${base} Technologies`, 1],
      [` ${base} `, 1],
    ])
    sheet.push({
      name: known ? retyped : base,
      sector: pick(random, pickWeighted(random, spaceWeights).labels),
      alreadyADeal: known,
    })
  }
  const namesCsv = csv([
    ['Startup', 'Sector', 'Notes'],
    ...sheet.map((row) => [
      row.name,
      row.sector,
      row.alreadyADeal ? '' : 'from the conference list',
    ]),
  ])

  return {
    deals,
    dealsCsv,
    dealsSheetCsv,
    peopleCsv,
    namesCsv,
    names: sheet,
    expected: {
      byStage: tally(deals.map((d) => d.stage)),
      byAppStage: tally(
        deals.map((d) => FUND_STAGE_IN_APP.get(d.stage)?.id ?? ''),
      ),
      byOwner: tally(deals.map(owner)),
      founders: deals.filter((d) => d.founder !== null).length,
      byChampion: tally(deals.flatMap((d) => d.champions)),
      bySpace: tally(deals.flatMap((d) => d.spaces)),
      distinctLabels: new Set(deals.flatMap((d) => d.labels)).size,
      blankLabels: deals.filter((d) => d.labels.length === 0).length,
      multiLabel: deals.filter((d) => d.labels.length > 1).length,
      twoChampions: deals.filter((d) => d.champions.length > 1).length,
      noDomain: deals.filter((d) => d.domain === '').length,
    },
  }
}
