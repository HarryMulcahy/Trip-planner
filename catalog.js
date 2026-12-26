const img = (seed) => `https://picsum.photos/seed/${seed}/640/420`;

const CATALOG = {
  lisbon: [
    { title: 'Group surf lesson at Carcavelos', description: '2-hour beginner-friendly surf class with instructors and gear included.', price: 45, category: 'activity', seed: 'lisbon-surf' },
    { title: 'Fado night in Alfama', description: 'Traditional Portuguese Fado performance with dinner in a historic tavern.', price: 55, category: 'food', seed: 'lisbon-fado' },
    { title: 'Sintra day trip (Pena Palace + gardens)', description: 'Guided minibus tour to Pena Palace, Quinta da Regaleira and Sintra old town.', price: 65, category: 'activity', seed: 'sintra-palace' },
    { title: 'Time Out Market food tour', description: 'Walk through Lisbon\'s best food hall with tastings from 8 local chefs.', price: 35, category: 'food', seed: 'timeout-market' },
    { title: 'LX Factory street art & rooftop', description: 'Explore Lisbon\'s creative hub — murals, indie shops, rooftop bar at sunset.', price: 0, category: 'activity', seed: 'lxfactory' },
    { title: 'Kayaking the Tagus at sunset', description: 'Guided paddle along the river with views of the 25 de Abril bridge.', price: 40, category: 'activity', seed: 'tagus-kayak' },
    { title: 'Pastéis de Belém tasting', description: 'Skip the queue with a guided tasting of the original custard tarts.', price: 12, category: 'food', seed: 'pasteis' },
    { title: 'Tuk-tuk hills tour', description: '30-minute fun ride through Lisbon\'s steepest and prettiest neighbourhoods.', price: 25, category: 'transport', seed: 'tuktuk' },
  ],
  kyoto: [
    { title: 'Fushimi Inari hike at sunrise', description: 'Beat the crowds on the famous thousand-torii-gate mountain trail.', price: 0, category: 'activity', seed: 'fushimi' },
    { title: 'Tea ceremony in Gion', description: 'Traditional matcha ceremony hosted by a tea master in a machiya townhouse.', price: 50, category: 'activity', seed: 'teaceremony' },
    { title: 'Kaiseki dinner in Pontocho', description: 'Multi-course seasonal kaiseki at a riverside restaurant.', price: 120, category: 'food', seed: 'kaiseki' },
    { title: 'Arashiyama bamboo grove + monkey park', description: 'Early-morning bamboo walk then hike to Iwatayama Monkey Park.', price: 15, category: 'activity', seed: 'arashiyama' },
    { title: 'Rickshaw ride through Gion', description: '30-minute puller-guided tour of the geisha district.', price: 60, category: 'activity', seed: 'rickshaw' },
    { title: 'Zen meditation session at Shunkoin', description: 'Introductory zazen meditation with a monk, English guidance.', price: 20, category: 'activity', seed: 'zen' },
    { title: 'Nishiki Market food crawl', description: 'Guided tasting walk through Kyoto\'s "kitchen" — pickles, tofu, sweets.', price: 30, category: 'food', seed: 'nishiki' },
    { title: 'Kimono rental & photoshoot', description: 'Full-day kimono/yukata rental with a photographer in Higashiyama.', price: 80, category: 'activity', seed: 'kimono' },
  ],
  paris: [
    { title: 'Seine river dinner cruise', description: '2-hour evening cruise with 3-course dinner and Eiffel Tower views.', price: 95, category: 'food', seed: 'seine-cruise' },
    { title: 'Eiffel Tower summit skip-the-line', description: 'Fast-track access to the top of the tower at sunset.', price: 30, category: 'activity', seed: 'eiffel' },
    { title: 'Louvre guided highlights tour', description: '90-minute expert tour covering Mona Lisa, Winged Victory and more.', price: 55, category: 'activity', seed: 'louvre' },
    { title: 'Montmartre walking tour + Sacré-Cœur', description: 'Free walking tour of artists\' quarter, ending at the basilica.', price: 10, category: 'activity', seed: 'montmartre' },
    { title: 'Croissant & coffee crawl in Le Marais', description: 'Taste-test the best viennoiserie in Le Marais with a local baker.', price: 18, category: 'food', seed: 'croissant' },
    { title: 'Catacombs underground tour', description: 'Guided walk through the eerie ossuary tunnels beneath the city.', price: 28, category: 'activity', seed: 'catacombs' },
    { title: 'Versailles palace & gardens bike tour', description: 'Full-day trip: palace tickets plus cycling the grand gardens.', price: 70, category: 'activity', seed: 'versailles' },
    { title: 'Wine tasting in a Saint-Germain cave', description: 'Small-group tasting of French classics in a 17th-century cellar.', price: 45, category: 'food', seed: 'wine-cellar' },
  ],
  generic: [
    { title: 'Free walking tour of the old town', description: 'Local-guided intro tour of the historic centre — tip based.', price: 0, category: 'activity', seed: 'walking-tour' },
    { title: 'Local food market tasting', description: 'Guided crawl through the main market with tastings at 6 stalls.', price: 25, category: 'food', seed: 'market' },
    { title: 'Sunset view at the best lookout', description: 'Directions and company for the city\'s top sunset spot.', price: 0, category: 'activity', seed: 'sunset' },
    { title: 'Museum highlights skip-the-line', description: 'Priority entry plus a 60-minute guided highlights tour.', price: 35, category: 'activity', seed: 'museum' },
    { title: 'Cooking class with a local chef', description: '3-hour class cooking regional dishes, then eat what you make.', price: 60, category: 'food', seed: 'cooking' },
    { title: 'Bike rental for the day', description: 'Explore the city on two wheels — helmet and route map included.', price: 15, category: 'transport', seed: 'bike' },
    { title: 'Boat tour of the harbour', description: 'Relaxed 90-minute harbour cruise with drinks.', price: 30, category: 'activity', seed: 'boat' },
    { title: 'Rooftop bar evening', description: 'Sunset drinks at one of the city\'s best rooftop bars.', price: 20, category: 'food', seed: 'rooftop' },
  ],
};

function matchCatalog(destination) {
  const d = String(destination || '').toLowerCase();
  for (const key of Object.keys(CATALOG)) {
    if (key !== 'generic' && d.includes(key)) return CATALOG[key];
  }
  return CATALOG.generic;
}

export function buildSuggestions(destination, currency) {
  return matchCatalog(destination).map((a, i) => ({
    id: `cat-${a.seed}`,
    title: a.title,
    description: a.description,
    price: a.price,
    currency: currency || 'USD',
    category: a.category,
    image: img(a.seed),
    source: 'catalog',
    seq: i + 1,
  }));
}
