import { normalizeIdentity } from '../shared/contracts.mjs';

const countries=new Map();
const names=new Intl.DisplayNames(['en'],{type:'region'});
for(let a=65;a<=90;a++) for(let b=65;b<=90;b++) {
  const code=String.fromCharCode(a,b);
  const name=names.of(code);
  if(name&&name!==code) {countries.set(code.toLowerCase(),code);countries.set(normalizeIdentity(name),code);}
}
for(const [alias,code] of [['usa','US'],['united states of america','US'],['uk','GB'],['great britain','GB'],['deutschland','DE']]) countries.set(alias,code);

function parts(value) {
  const [city,...qualifiers]=normalizeIdentity(value).split(',').map(x=>x.trim()).filter(Boolean);
  const country=new Set(),regions=new Set();
  // Structured addresses serialize locality, region, country in that order. A
  // region such as CA must not be interpreted as Canada when US follows it.
  if(countries.has(qualifiers.at(-1))) country.add(countries.get(qualifiers.pop()));
  for(const qualifier of qualifiers) if(qualifier!==city) regions.add(qualifier);
  return {city,country,regions};
}

// Every qualifier supplied by the lead/filter needs supporting posting evidence.
export function locationMatches(expected,actual) {
  const left=parts(expected),right=parts(actual);
  if(!left.city||left.city!==right.city) return false;
  if(left.country.size&&(!right.country.size||![...left.country].every(code=>right.country.has(code)))) return false;
  return [...left.regions].every(region=>right.regions.has(region));
}
