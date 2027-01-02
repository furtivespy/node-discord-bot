import filter from "lodash/filter.js";
import sample from "lodash/sample.js";

const BASE_URL = "https://api.urbandictionary.com/v0";

class UrbanDictionary {
  static async search(searchTerm) {
    const query = new URLSearchParams();
    query.set("term", searchTerm);
    const res = await fetch(`${BASE_URL}/define?${query.toString()}`);
    if (!res.ok) {
      throw new Error(`Urban Dictionary search failed (${res.status})`);
    }
    const searchResults = await res.json();
    const list = Array.isArray(searchResults?.list) ? searchResults.list : [];
    if (list.length === 0) return [];
    const exactMatches = filter(
      list,
      (d) => String(d?.word ?? "").toLowerCase() === String(searchTerm).toLowerCase()
    );
    if (exactMatches.length === 0) return list;
    return exactMatches;
  }

  static async randomSearch() {
    const res = await fetch(`${BASE_URL}/random`);
    if (!res.ok) {
      throw new Error(`Urban Dictionary random failed (${res.status})`);
    }
    const searchResults = await res.json();
    return Array.isArray(searchResults?.list) ? searchResults.list : [];
  }

  static async top(searchTerm) {
    const fullList = await this.search(searchTerm);
    if (fullList.length === 0) return null;
    const sorted = [...fullList].sort(
      (a, b) => (b.thumbs_up - b.thumbs_down) - (a.thumbs_up - a.thumbs_down)
    );
    return sorted[0];
  }

  static async random(searchTerm = null) {
    if (!searchTerm) {
      const randos = await this.randomSearch();
      return randos[0] ?? null;
    }
    const results = await this.search(searchTerm);
    return sample(results) ?? null;
  }
}

export default UrbanDictionary;
