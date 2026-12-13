import '@testing-library/jest-dom';

// JSDOM has no Web Locks. Model non-blocking exclusive acquisition, including
// contention, until the async operation settles. Dedicated tests cover absence.
const held = new Set<string>();
Object.defineProperty(navigator, 'locks', {configurable:true, value:{
  request: async (name:string, options:{ifAvailable:boolean}, work:(lock:{name:string}|null)=>unknown) => {
    if (!options.ifAvailable) throw new Error('Unsupported test lock request');
    if (held.has(name)) return work(null);
    held.add(name);
    try { return await work({name}); } finally { held.delete(name); }
  },
}});
