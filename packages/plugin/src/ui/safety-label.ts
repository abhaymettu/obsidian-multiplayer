// The live-head safety words (spec 5.8) change with every op: name the relay seq they were read at, so two people
// compare words at the same edit.
export const safetyLabel = (seq: string): string => (seq ? `Safety words at edit ${seq}` : "Safety words");
