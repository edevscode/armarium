/**
 * Cryptographically strong, 100% client-side passphrase & secret generator.
 * Uses Web Crypto CSPRNG (crypto.getRandomValues) with unbiased rejection sampling.
 * Never logs, transmits, or persists generated values.
 */

// 1,144 curated, distinct, easy-to-type everyday English words (~10.16 bits per word).
// 5 words + random 2-digit number (10..99) = ~57.29 bits of entropy
// (paired with Argon2id 64 MiB, t=3, p=1 for vault key derivation).
export const PASSPHRASE_WORDS: readonly string[] = [
  'acorn', 'adobe', 'agate', 'alder', 'amber', 'anchor', 'anise', 'anvil',
  'apron', 'arbor', 'arch', 'arrow', 'aspen', 'atlas', 'attic', 'autumn',
  'badge', 'baker', 'balm', 'bamboo', 'banner', 'barge', 'barley', 'barrel',
  'basalt', 'basin', 'basket', 'beacon', 'beaker', 'beech', 'belfry', 'berry',
  'birch', 'bison', 'blade', 'blanket', 'blaze', 'bloom', 'bluff', 'board',
  'bobbin', 'bonnet', 'border', 'bottle', 'bough', 'boulder', 'bramble', 'branch',
  'brass', 'breeze', 'brick', 'bridge', 'bridle', 'brine', 'bronze', 'brook',
  'broom', 'brush', 'buckle', 'budget', 'bugle', 'bundle', 'burlap', 'button',
  'cabin', 'cable', 'cactus', 'cairn', 'calico', 'camel', 'camera', 'canopy',
  'canvas', 'canyon', 'caper', 'carafe', 'carbon', 'card', 'cargo', 'carol',
  'carpet', 'carrot', 'carton', 'carve', 'castle', 'cedar', 'cellar', 'chalk',
  'chapel', 'charm', 'chart', 'cherry', 'chisel', 'chord', 'cider', 'cinder',
  'cipher', 'circle', 'citron', 'clasp', 'clay', 'cliff', 'cloak', 'clock',
  'clover', 'cobalt', 'cobble', 'cocoa', 'codex', 'coffee', 'collar', 'column',
  'comet', 'compass', 'copper', 'coral', 'cord', 'cornet', 'cotton', 'cove',
  'cradle', 'craft', 'crane', 'crate', 'crayon', 'creek', 'crest', 'cricket',
  'crocus', 'crown', 'crumb', 'crystal', 'cupola', 'curio', 'current', 'curtain',
  'cypress', 'dagger', 'dahlia', 'daisy', 'damask', 'dapple', 'dawn', 'delta',
  'denim', 'depot', 'desert', 'desk', 'dewdrop', 'dial', 'diary', 'dimple',
  'dinghy', 'diorama', 'dock', 'dolmen', 'domino', 'donkey', 'dormer', 'dowel',
  'draft', 'drape', 'drawer', 'drift', 'drum', 'dune', 'dusk', 'easel',
  'ebony', 'echo', 'eddy', 'egret', 'elder', 'elm', 'ember', 'emerald',
  'enamel', 'engine', 'entry', 'epoch', 'ermine', 'etch', 'fable', 'fabric',
  'facet', 'falcon', 'fallow', 'faucet', 'feather', 'feldspar', 'fennel', 'fern',
  'ferret', 'ferry', 'fiddle', 'field', 'fig', 'filbert', 'fillet', 'finch',
  'firkin', 'fjord', 'flagon', 'flannel', 'flask', 'flax', 'fleece', 'flint',
  'flock', 'flora', 'flute', 'folio', 'forage', 'forest', 'forge', 'fossil',
  'fountain', 'fox', 'frame', 'fresco', 'fringe', 'frost', 'funnel', 'furrow',
  'gable', 'gale', 'galley', 'gambit', 'garden', 'garland', 'garnet', 'garret',
  'gasket', 'gate', 'gauge', 'gazebo', 'gecko', 'geyser', 'gimbal', 'ginger',
  'ginkgo', 'glacier', 'glade', 'glass', 'glaze', 'gleam', 'glider', 'globe',
  'glove', 'goblet', 'gold', 'gondola', 'gopher', 'gorge', 'grain', 'granite',
  'grape', 'gravel', 'griddle', 'griffin', 'groove', 'grotto', 'grove', 'guild',
  'guitar', 'gully', 'gusset', 'harbor', 'harp', 'harrow', 'harvest', 'hatch',
  'haven', 'hawk', 'hazel', 'hearth', 'heather', 'hedge', 'helm', 'hemlock',
  'herald', 'heron', 'hickory', 'hill', 'hinge', 'hollow', 'holly', 'honey',
  'horizon', 'hornet', 'hostel', 'hound', 'hummock', 'hurdle', 'husk', 'ibex',
  'icicle', 'igloo', 'index', 'indigo', 'ingot', 'inlet', 'inkwell', 'iris',
  'iron', 'island', 'isthmus', 'ivory', 'jacket', 'jackal', 'jade', 'jar',
  'jasmine', 'jasper', 'javelina', 'jersey', 'jetty', 'jigsaw', 'jonquil', 'journal',
  'juniper', 'kayak', 'keel', 'kelp', 'kennel', 'kernel', 'kestrel', 'kettle',
  'key', 'kiln', 'kimono', 'kindling', 'kinglet', 'kiosk', 'kite', 'knapsack',
  'knoll', 'knot', 'koala', 'lacquer', 'ladder', 'ladle', 'lagoon', 'lamp',
  'lance', 'lantern', 'lapel', 'larch', 'larder', 'lark', 'latch', 'lathe',
  'lattice', 'laurel', 'lava', 'lavender', 'ledger', 'lemon', 'lens', 'lentil',
  'leopard', 'letter', 'lever', 'lichen', 'lilac', 'limpet', 'linden', 'linen',
  'linnet', 'lintel', 'lizard', 'llama', 'locket', 'locust', 'lodge', 'loft',
  'logbook', 'loom', 'lotus', 'loupe', 'lumber', 'lunar', 'lupine', 'lute',
  'lynx', 'macaw', 'madder', 'magnet', 'magpie', 'mahogany', 'mallet', 'mallow',
  'mango', 'manor', 'mantel', 'mantis', 'maple', 'marble', 'margin', 'marigold',
  'marina', 'marlin', 'marmot', 'marrow', 'marsh', 'marten', 'mason', 'mast',
  'matrix', 'meadow', 'medal', 'medlar', 'melon', 'memoir', 'mercury', 'merlin',
  'mesa', 'meteor', 'mica', 'mill', 'millet', 'mimosa', 'mineral', 'minnow',
  'mint', 'mirror', 'mitten', 'moat', 'mohair', 'mortar', 'mosaic', 'moss',
  'moth', 'motto', 'mound', 'mulberry', 'mural', 'muslin', 'mustard', 'myrtle',
  'nautilus', 'nectar', 'needle', 'nest', 'nettle', 'newt', 'nickel', 'nimbus',
  'noodle', 'notch', 'novel', 'nozzle', 'nutmeg', 'oak', 'oar', 'oasis',
  'oatmeal', 'obelisk', 'oboe', 'ochre', 'octave', 'olive', 'omega', 'onyx',
  'opal', 'opera', 'oracle', 'orange', 'orchard', 'orchid', 'oriole', 'osprey',
  'otter', 'oven', 'owl', 'oyster', 'packet', 'paddle', 'padlock', 'pagoda',
  'pail', 'palace', 'palette', 'palm', 'pampas', 'panda', 'panel', 'pansy',
  'panther', 'pantry', 'papaya', 'paper', 'papyrus', 'parapet', 'parcel', 'parchment',
  'parka', 'parlor', 'parrot', 'parsley', 'pastel', 'pasture', 'patch', 'patina',
  'patio', 'pavilion', 'pebble', 'pecan', 'pedal', 'pelican', 'pencil', 'pendant',
  'penguin', 'pennant', 'peony', 'pepper', 'perch', 'pergola', 'peridot', 'petal',
  'petrel', 'pewter', 'pheasant', 'piccolo', 'picket', 'pier', 'pigeon', 'pillar',
  'pillow', 'pilot', 'pine', 'pinion', 'pinnacle', 'pintail', 'piper', 'pipit',
  'pistil', 'pitcher', 'pivot', 'plaid', 'planet', 'plank', 'plaster', 'plaza',
  'plinth', 'plover', 'plume', 'plummet', 'pocket', 'podium', 'poplar', 'poppy',
  'porch', 'portal', 'porter', 'portico', 'possum', 'poster', 'pottery', 'pouch',
  'prairie', 'preface', 'prelude', 'pretzel', 'primer', 'prism', 'privet', 'prow',
  'puffin', 'pulley', 'pumice', 'pumpkin', 'puppet', 'purlin', 'puzzle', 'pylon',
  'quail', 'quarry', 'quartet', 'quartz', 'quaver', 'quell', 'quiche', 'quill',
  'quilt', 'quince', 'quiver', 'quokka', 'rabbit', 'raccoon', 'radish', 'rafter',
  'raft', 'raisin', 'ramble', 'rampart', 'ranch', 'raptor', 'rascal', 'rattan',
  'raven', 'ravine', 'rebus', 'record', 'redwood', 'reed', 'reef', 'regatta',
  'relic', 'relish', 'resin', 'retort', 'revel', 'ribbon', 'ridge', 'rigging',
  'ripple', 'river', 'rivet', 'robin', 'rocket', 'rodeo', 'roller', 'rooftop',
  'rookery', 'rosetta', 'rosin', 'rotunda', 'rowan', 'rowboat', 'rubric', 'ruby',
  'rudder', 'ruffle', 'runnel', 'russet', 'saddle', 'saffron', 'sage', 'saguaro',
  'sail', 'salmon', 'saloon', 'salver', 'samovar', 'sandal', 'sandbar', 'sapling',
  'sapphire', 'sarong', 'satchel', 'satin', 'saucer', 'sauna', 'savanna', 'savory',
  'sawmill', 'scabbard', 'scaffold', 'scale', 'scallop', 'scarab', 'scarf', 'scepter',
  'schooner', 'sconce', 'scooter', 'scroll', 'scull', 'seabird', 'seaport', 'season',
  'seawall', 'sedge', 'seedling', 'sequoia', 'seraph', 'serene', 'serpent', 'sesame',
  'settle', 'sextant', 'shackle', 'shadow', 'shale', 'shallot', 'shamrock', 'shanty',
  'sheaf', 'shears', 'shelf', 'shell', 'shelter', 'sherbet', 'shield', 'shingle',
  'shipyard', 'shoal', 'shogun', 'shovel', 'shrew', 'shrike', 'shrub', 'shutter',
  'shuttle', 'sienna', 'sieve', 'signal', 'signet', 'silage', 'silica', 'silk',
  'silo', 'silver', 'simmer', 'sinew', 'siphon', 'siskin', 'skiff', 'skillet',
  'skylark', 'slate', 'sledge', 'sleigh', 'sloop', 'sluice', 'smelt', 'smock',
  'snipe', 'snorkel', 'snowcap', 'socket', 'sofa', 'solace', 'solar', 'solstice',
  'sonata', 'sonnet', 'sorrel', 'spade', 'spaniel', 'spar', 'sparrow', 'spatula',
  'specter', 'spelt', 'sphere', 'sphinx', 'spice', 'spider', 'spigot', 'spindle',
  'spinet', 'spiral', 'spire', 'spirea', 'sponge', 'spool', 'spoon', 'spruce',
  'spur', 'squall', 'squash', 'squire', 'stable', 'stanza', 'staple', 'starling',
  'statue', 'stave', 'steeple', 'stencil', 'steppe', 'sterling', 'stew', 'stilt',
  'stirrup', 'stitch', 'stoat', 'stockade', 'stone', 'stool', 'stork', 'storm',
  'stove', 'strand', 'strata', 'straw', 'stream', 'strider', 'stucco', 'studio',
  'sturgeon', 'stylus', 'suede', 'sugar', 'sumac', 'summit', 'sunbeam', 'sundial',
  'sunfish', 'sunrise', 'sunset', 'surrey', 'swallow', 'swan', 'swatch', 'swivel',
  'sycamore', 'symbol', 'synod', 'syrup', 'tablet', 'tackle', 'taffeta', 'taiga',
  'tailor', 'talon', 'tamale', 'tamarind', 'tandem', 'tangelo', 'tangle', 'tankard',
  'tannin', 'tansy', 'taper', 'tapestry', 'tapir', 'tarmac', 'tarn', 'taro',
  'tarragon', 'tartan', 'tassel', 'tavern', 'teacup', 'teak', 'teal', 'teapot',
  'teasel', 'temple', 'tempo', 'tenant', 'tender', 'tendril', 'tenon', 'tenor',
  'terrace', 'terrier', 'tether', 'textile', 'thatch', 'thicket', 'thimble', 'thistle',
  'thorax', 'thorn', 'thread', 'thresh', 'thrift', 'thrush', 'thumb', 'thyme',
  'tiara', 'ticket', 'tidal', 'tiger', 'tiller', 'timber', 'timbre', 'timothy',
  'tinder', 'tinfoil', 'tinker', 'tinsel', 'tintype', 'tippet', 'titan', 'toad',
  'toffee', 'toggle', 'token', 'tomato', 'tome', 'topaz', 'topiary', 'torch',
  'torpedo', 'torrent', 'tortoise', 'totem', 'toucan', 'tower', 'trace', 'trammel',
  'trapeze', 'traveler', 'trawler', 'tray', 'treacle', 'treadle', 'treasure', 'treble',
  'trefoil', 'trellis', 'tremolo', 'trench', 'trestle', 'triad', 'trident', 'trifle',
  'trillium', 'trinket', 'trio', 'tripod', 'triton', 'trolley', 'trough', 'trout',
  'trowel', 'truffle', 'trumpet', 'trundle', 'truss', 'tubing', 'tulip', 'tumbler',
  'tundra', 'tunic', 'tunnel', 'turban', 'turbine', 'turf', 'turkey', 'turmeric',
  'turnip', 'turnstile', 'turret', 'turtle', 'tussock', 'tuxedo', 'tweed', 'twig',
  'twilight', 'twill', 'twine', 'tympani', 'typhoon', 'ukulele', 'umber', 'umbrella',
  'umpire', 'unicorn', 'unison', 'upland', 'urchin', 'utensil', 'valance', 'vale',
  'valet', 'valley', 'valise', 'valve', 'vanilla', 'vantage', 'vapor', 'varnish',
  'vase', 'vassal', 'vault', 'vector', 'vellum', 'velour', 'velvet', 'veneer',
  'veranda', 'verbena', 'verdant', 'verdict', 'verge', 'vermilion', 'vervain', 'vesper',
  'vessel', 'vestibule', 'vestry', 'vetch', 'viaduct', 'vial', 'vibrato', 'vicar',
  'vignette', 'viking', 'villa', 'village', 'vinegar', 'vineyard', 'vintage', 'viola',
  'violet', 'violin', 'viper', 'vireo', 'virgo', 'viscount', 'visor', 'vista',
  'vixen', 'volcano', 'volley', 'vortex', 'votive', 'voucher', 'voyage', 'wader',
  'wafer', 'waffle', 'wagon', 'wagtail', 'wainscot', 'walnut', 'walrus', 'waltz',
  'wampum', 'wander', 'warbler', 'warden', 'wardrobe', 'warren', 'wasabi', 'washer',
  'wasp', 'watch', 'water', 'wattle', 'wavelet', 'waxwing', 'wayfarer', 'weasel',
  'weather', 'weaver', 'wedge', 'weevil', 'weir', 'well', 'welter', 'wether',
  'whale', 'wharf', 'wheat', 'wheel', 'whelk', 'whetstone', 'whiffle', 'whimbrel',
  'whinny', 'whippet', 'whirl', 'whisk', 'whisker', 'whistle', 'whiting', 'wicket',
  'widgeon', 'widow', 'wiggle', 'wigwam', 'wildcat', 'willow', 'wimple', 'winch',
  'windfall', 'windmill', 'window', 'windrow', 'wingnut', 'winkle', 'winnow', 'winter',
  'wire', 'wisent', 'wisp', 'wisteria', 'witch', 'wither', 'wizard', 'woad',
  'wobble', 'wolf', 'wombat', 'wonder', 'woodbine', 'woodcock', 'woodcut', 'woodland',
  'woodlark', 'woodlot', 'wool', 'woolen', 'worry', 'worsted', 'wort', 'wrack',
  'wraith', 'wrangle', 'wrapper', 'wrasse', 'wreath', 'wren', 'wrench', 'wrestle',
  'wringer', 'wrinkle', 'wrist', 'writer', 'wrought', 'wyvern', 'xylem', 'yacht',
  'yarrow', 'yawl', 'yearling', 'yeast', 'yellow', 'yeoman', 'yew', 'yodel',
  'yoke', 'yonder', 'yucca', 'yule', 'zebra', 'zenith', 'zephyr', 'zero',
  'zest', 'zigzag', 'zinc', 'zinnia', 'zipper', 'zircon', 'zither', 'zodiac',
];

const SECRET_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // excludes I, O
const SECRET_LOWER = 'abcdefghijkmnopqrstuvwxyz'; // excludes l
const SECRET_DIGITS = '23456789'; // excludes 0, 1
const SECRET_SYMBOLS = '!@#$%^&*-_=+';
const SECRET_ALL = SECRET_UPPER + SECRET_LOWER + SECRET_DIGITS + SECRET_SYMBOLS;

/**
 * Uniform random integer in [0, maxExclusive) using rejection sampling
 * on Web Crypto CSPRNG (eliminates modulo bias).
 */
export function randomInt(maxExclusive: number): number {
  if (!Number.isInteger(maxExclusive) || maxExclusive <= 0 || maxExclusive > 0x100000000) {
    throw new RangeError('Invalid upper bound for CSPRNG.');
  }
  const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
  const buf = new Uint32Array(1);
  let value: number;
  do {
    crypto.getRandomValues(buf);
    value = buf[0];
  } while (value >= limit);
  return value % maxExclusive;
}

/**
 * Generates a memorable, high-entropy vault passphrase using independent uniform draws
 * from PASSPHRASE_WORDS plus a random 2-digit number (10..99).
 */
export function generateVaultPassphrase(wordCount = 5): string {
  const count = Math.max(4, Math.min(8, Math.floor(wordCount)));
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    parts.push(PASSPHRASE_WORDS[randomInt(PASSPHRASE_WORDS.length)]);
  }
  parts.push(String(10 + randomInt(90)));
  return parts.join('-');
}

/**
 * Generates a high-entropy random secret password (default 24 chars, ~146 bits)
 * guaranteeing at least one uppercase, lowercase, digit, and symbol, uniformly shuffled.
 */
export function generateStrongSecret(length = 24): string {
  const len = Math.max(16, Math.min(64, Math.floor(length)));
  const chars: string[] = [
    SECRET_UPPER[randomInt(SECRET_UPPER.length)],
    SECRET_LOWER[randomInt(SECRET_LOWER.length)],
    SECRET_DIGITS[randomInt(SECRET_DIGITS.length)],
    SECRET_SYMBOLS[randomInt(SECRET_SYMBOLS.length)],
  ];

  for (let i = chars.length; i < len; i++) {
    chars.push(SECRET_ALL[randomInt(SECRET_ALL.length)]);
  }

  // Unbiased Fisher-Yates shuffle
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }

  return chars.join('');
}
