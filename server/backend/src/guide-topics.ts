import { GUIDE_DIRECTORS } from "./guide-directors.js";
import { titleWords } from "./title-match.js";

/**
 * What Churn offers a guide to, besides directors: kinds of film, movements,
 * countries and ways of making them. Chosen by hand, so the offer appears only
 * for real subjects and looking costs nothing and is sent nowhere.
 *
 * One to a line: the name to show, its article on the English Wikipedia when
 * that is called something else, and other names people type. A line with a
 * `#` names the group those after it are browsed in.
 */
const TOPICS = `
# Genres
Film noir||noir, films noirs
Neo-noir
Horror films|Horror film|horror
Folk horror
Gothic films|Gothic film|gothic horror
Body horror
Psychological horror
Slasher films|Slasher film|slasher
Zombie films|Zombie film|zombie
Vampire films|Vampire film|vampire
Monster movies|Monster movie|monster
Kaiju||giant monster
Found footage|Found footage film|found footage horror
Japanese horror||j-horror
Giallo
Science fiction films|Science fiction film|science fiction, sci-fi, scifi, sf
Cyberpunk
Time travel in films|Time travel in fiction|time travel, time loop
Fantasy films|Fantasy film|fantasy
Superhero films|Superhero film|superhero, comic book
Action films|Action film|action
Adventure films|Adventure film|adventure
Martial arts films|Martial arts film|martial arts, kung fu, kungfu
Wuxia
Samurai films|Samurai cinema|samurai, chanbara, chambara
Swashbucklers|Swashbuckler film|swashbuckler, pirate
Spy films|Spy film|spy, espionage
Heist films|Heist film|heist, caper, bank robbery
Gangster films|Gangster film|gangster, mob, mafia
Crime films|Crime film|crime
Mystery films|Mystery film|mystery, whodunit, murder mystery, detective
Thrillers|Thriller film|thriller
Psychological thrillers|Psychological thriller|psychological thriller
Courtroom dramas|Legal drama|courtroom drama, courtroom, legal
Yakuza films|Yakuza film|yakuza
Heroic bloodshed||gun fu
Westerns|Western film|western, cowboy
Spaghetti Westerns|Spaghetti Western|spaghetti western, italian western
Revisionist Westerns|Revisionist Western|revisionist western
War films|War film|war, world war ii, ww2
Anti-war films|Anti-war film|anti-war, antiwar
Disaster films|Disaster film|disaster
Survival films|Survival film|survival
Road movies|Road movie|road trip, road
Epic films|Epic film|epic
Historical dramas|Historical drama|historical, historical film, period, costume drama, period drama
Sword-and-sandal||sword and sandal, peplum
Biographical films|Biographical film|biographical, biopic
Sports films|Sports film|sports, sport
Mountain films|Mountain film|mountain, climbing, mountaineering
Dance films|Dance film|dance
Musicals|Musical film|musical
Concert films|Concert film|concert
Comedies|Comedy film|comedy, funny
Screwball comedy||screwball
Slapstick films|Slapstick film|slapstick
Romantic comedies|Romantic comedy|romantic comedy, romcom, rom-com, rom com
Romance films|Romance film|romance, romantic, love story
Black comedy|Dark humor|dark comedy, dark humor
Satire films|Satire (film and television)|satire
Parody films|Parody film|parody, spoof
Mockumentaries|Mockumentary|mockumentary
Buddy films|Buddy film|buddy, buddy comedy
Teen films|Teen film|teen, high school
Coming-of-age stories|Coming-of-age story|coming of age, growing up
Melodrama||melodramas, tearjerker, weepie
Drama films|Drama (film and television)|drama
Silent films|Silent film|silent, silent era
B movies|B movie|b picture
Cult films|Cult film|cult
Midnight movies|Midnight movie|midnight
Art films|Art film|art house, arthouse, art-house
Independent films|Independent film|independent, indie
Experimental films|Experimental film|experimental, avant-garde, avant garde
Documentaries|Documentary film|documentary, docs
Nature documentaries|Nature documentary|nature documentary, wildlife documentary, nature, wildlife
Cinéma vérité||cinema verite, direct cinema
Blaxploitation
Exploitation films|Exploitation film|exploitation, grindhouse
Pre-Code Hollywood||pre-code, precode, pre code
Animation||animated, cartoon
Anime
Stop motion||stop-motion, claymation, clay animation
Hand-drawn animation|Traditional animation|traditional animation, hand drawn animation, hand-drawn, 2d animation
Rotoscoping||rotoscope
Silhouette animation||cutout animation
# Movements
German Expressionism|German expressionist cinema|german expressionist, expressionism, expressionist
Soviet montage|Soviet montage theory|soviet montage theory, montage theory
French Impressionist cinema|French impressionist cinema|french impressionism, impressionist cinema
Poetic realism
Italian neorealism||neorealism, italian neo-realism, neo-realism
French New Wave||nouvelle vague, new wave
British New Wave
Free Cinema
Kitchen sink realism||kitchen sink drama, kitchen sink
Social realism|Social realism|social realist
Czechoslovak New Wave||czech new wave
Polish Film School
Japanese New Wave
Hong Kong New Wave
New Taiwanese Cinema|Cinema of Taiwan|taiwanese new wave, new taiwanese cinema, taiwan new cinema, taiwanese, taiwan
Australian New Wave
New German Cinema
New Hollywood||american new wave, hollywood renaissance
Classical Hollywood|Classical Hollywood cinema|classical hollywood cinema, classic hollywood, golden age of hollywood, old hollywood
Cinema Novo
Third Cinema
Parallel cinema||indian new wave
Iranian New Wave||iranian, iran, cinema of iran
Romanian New Wave||romanian, romania
Dogme 95||dogme, dogma 95
New French Extremity
New Queer Cinema|New queer cinema|queer cinema, lgbtq, lgbt, gay
L.A. Rebellion||la rebellion
Mumblecore
Slow cinema
No wave cinema||no wave
Surrealist cinema||surrealism, surrealist, surreal
Feminist film theory||feminist film, feminist, male gaze
Women's cinema||female directors, women directors, women filmmakers
Auteur theory|Auteur|auteur, auteurs, auteurism
African American cinema||black cinema, african-american cinema
# Genres
Hammer Horror|Hammer Film Productions|hammer horror, hammer, hammer film productions
Ealing comedies||ealing comedy, ealing
Studio Ghibli||ghibli
Pixar
Aardman|Aardman Animations|aardman animations
Universal Monsters||universal monster, universal horror
# Countries
French cinema|Cinema of France|french, france
Italian cinema|Cinema of Italy|italian, italy
German cinema|Cinema of Germany|german, germany
British cinema|Cinema of the United Kingdom|british, uk
Irish cinema|Cinema of Ireland|irish, ireland
Spanish cinema|Cinema of Spain|spanish, spain
Swedish cinema|Cinema of Sweden|swedish, sweden
Danish cinema|Cinema of Denmark|danish, denmark
Polish cinema|Cinema of Poland|polish, poland
Soviet cinema|Cinema of the Soviet Union|soviet, soviet union
Russian cinema|Cinema of Russia|russian, russia
Greek cinema|Cinema of Greece|greek, greece, greek weird wave
Turkish cinema|Cinema of Turkey|turkish, turkey
Indian cinema|Cinema of India|indian, india
Bollywood|Hindi cinema|hindi, hindi cinema
Chinese cinema|Cinema of China|chinese, china
Hong Kong cinema|Cinema of Hong Kong|hong kong
Japanese cinema|Cinema of Japan|japanese, japan
Korean cinema|Cinema of South Korea|south korean cinema, south korean, korean, south korea, korea
Thai cinema|Cinema of Thailand|thai, thailand
Mexican cinema|Cinema of Mexico|mexican, mexico, golden age of mexican cinema
Brazilian cinema|Cinema of Brazil|brazilian
Argentine cinema|Cinema of Argentina|argentine, argentinian, argentina
Australian cinema|Cinema of Australia|australian
New Zealand cinema|Cinema of New Zealand|new zealand
Canadian cinema|Cinema of Canada|canadian, canada
African cinema|Cinema of Africa|african, africa
Nigerian cinema|Cinema of Nigeria|nigerian, nollywood
Senegalese cinema|Cinema of Senegal|senegalese, senegal
# Filmmaking
Long takes|Long take|long take, one shot, one-shot, oner, single take, tracking shot, unbroken shot
Tracking shots|Tracking shot|tracking shot, dolly shot
Montage|Montage (filmmaking)|film montage
Film editing||editing, cutting
Jump cuts|Jump cut|jump cut
Match cuts|Match cut|match cut
Continuity editing
Deep focus
Cinematography||camera work, camerawork
Mise-en-scène||mise en scene
Low-key lighting||chiaroscuro
Colour in film|Color motion picture film|color in film, colour in film, color, colour
Technicolor
Split screen|Split screen effect|split-screen
Slow motion||slow-motion, bullet time
Dutch angles|Dutch angle|dutch angle, canted angle
Dolly zoom||vertigo effect, vertigo shot
Point-of-view shots|Point-of-view shot|point of view shot, pov shot, pov
Handheld camera|Hand-held camera|handheld, hand-held camera, shaky camera, shaky cam
Steadicam
Widescreen||cinemascope, 70mm, 70 mm, anamorphic
3D films|3D film|3d
Visual effects||vfx, cgi, special effects, special effect
Miniature effects|Miniature effect|miniatures, miniature effect, model work
Matte paintings|Matte painting|matte painting
Film scores|Film score|film score, film music, movie music, score, scores, soundtrack
Sound design||sound in film
Voice-over||voiceover, narration, voice over
Nonlinear narrative||non-linear, nonlinear, non-linear narrative, non-linear storytelling, nonlinear storytelling
Flashbacks|Flashback (narrative)|flashback
Unreliable narrator||unreliable narrators
Breaking the fourth wall|Fourth wall|fourth wall, break the fourth wall
Plot twists|Plot twist|plot twist, twist ending, twist endings
MacGuffin||mcguffin
Femme fatale||femmes fatales
Final girl
Method acting
Film adaptations|Film adaptation|film adaptation, adaptations, book adaptations
Metacinema||films about films, movies about movies, films about filmmaking, movies about making movies
Car chases|Car chase|car chase
`;

/** Good places to begin, a few of which are shown each day, taking turns between the groups. */
const IDEAS = `
Film noir
French New Wave
Long takes
Japanese cinema
Heist films
Unreliable narrator
Giallo
Italian neorealism
Film scores
Korean cinema
Screwball comedy
Dolly zoom
Spaghetti Westerns
New Hollywood
Match cuts
Iranian New Wave
Folk horror
Technicolor
Samurai films
German Expressionism
Sound design
Hong Kong cinema
Road movies
Slow cinema
Mise-en-scène
Senegalese cinema
Stop motion
Dogme 95
Femme fatale
Mexican cinema
`;
const IDEAS_A_DAY = 6;

export interface GuideTopic {
  /** Also names its guide, so the article it comes from must not change lightly. */
  id: string;
  name: string;
  /** On the English Wikipedia. */
  article: string;
  director: boolean;
}

interface Listed extends GuideTopic {
  group?: string;
  keys: string[];
}

let listed: { subjects: Listed[]; byKey: Map<string, Listed>; byId: Map<string, Listed> } | undefined;

function topics() {
  if (listed) return listed;
  let group = "";
  const subjects = TOPICS.trim().split("\n").flatMap((line): Listed[] => {
    if (line.startsWith("# ")) {
      group = line.slice(2);
      return [];
    }
    const [name, article, others] = line.split("|");
    return [{
      group,
      id: slug(name!), name: name!, article: article || name!, director: false,
      keys: [name!, ...(others ? others.split(", ") : [])].map(key),
    }];
  });
  const directors = GUIDE_DIRECTORS.split("\n").map((article): Listed => {
    const name = article.replace(/ \(.*\)$/, "");
    return { id: slug(article), name, article, director: true, keys: [key(name)] };
  });
  const byKey = new Map<string, Listed>();
  const byId = new Map<string, Listed>();
  for (const topic of [...subjects, ...directors]) {
    if (!byId.has(topic.id)) byId.set(topic.id, topic);
    for (const name of topic.keys) if (!byKey.has(name)) byKey.set(name, topic);
  }
  return (listed = { subjects, byKey, byId });
}

const shown = ({ id, name, article, director }: Listed): GuideTopic => ({ id, name, article, director });

const slug = (name: string) =>
  name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const key = (text: string) => titleWords(text).text.join(" ");

/** "Best heist movies" and "films about time travel" are about heists and time travel. */
const AROUND = /^(?:(?:best|great|greatest|good|classic|famous|guide|to|about|films?|movies?)\s+)+|\s+(?:films?|movies?|genre|directors?)$/g;
/** This much of a name is enough to offer it before it is finished. */
const ENOUGH_LETTERS = 7;

/** Everything but directors, in groups to browse, each by name. */
export function guideGroups(): Array<{ title: string; topics: GuideTopic[] }> {
  const groups = new Map<string, GuideTopic[]>();
  for (const topic of topics().subjects) groups.set(topic.group!, [...(groups.get(topic.group!) ?? []), shown(topic)]);
  return [...groups].map(([title, found]) => ({ title, topics: found.sort((a, b) => a.name.localeCompare(b.name, "en")) }));
}

/** A few to try, others each day. `isOpen` says whether one can still be asked for. */
export function guideIdeas(now: Date, isOpen: (topic: GuideTopic) => boolean): GuideTopic[] {
  const ideas = IDEAS.trim().split("\n").map((name) => guideTopic(slug(name))!);
  const first = (Math.floor(now.getTime() / 86_400_000) * IDEAS_A_DAY) % ideas.length;
  return [...ideas.slice(first), ...ideas.slice(0, first)].filter(isOpen).slice(0, IDEAS_A_DAY);
}

export function guideTopic(id: string): GuideTopic | undefined {
  const found = topics().byId.get(id);
  return found && shown(found);
}

/**
 * What somebody searching for this might want a guide to. `person` is who the
 * search turned out to be for, when it was somebody's name.
 */
export function findGuideTopic(query: string, person?: string): GuideTopic | undefined {
  const { subjects, byKey } = topics();
  const typed = key(query);
  const about = typed.replace(AROUND, "").trim();
  const found = byKey.get(typed) ?? (about ? byKey.get(about) : undefined) ?? (person ? byKey.get(key(person)) : undefined);
  if (found) return shown(found);
  if (typed.length < ENOUGH_LETTERS) return undefined;
  const begun = subjects.find((topic) => topic.keys.some((name) => name.startsWith(typed)));
  return begun && shown(begun);
}
