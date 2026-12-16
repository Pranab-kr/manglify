const paths = {
  select: "M3 9V4h5m8 0h5v5M3 15v5h5m8 0h5v-5M8 9h8m-4 0v7m-2 0h4",
  folder: "M3 7V5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v2M3 7v12a1 1 0 0 0 1 1h15l3-10H6L3 19",
  book: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
  edit: "M14 5l5 5M4 20l5-1L21 7q1-1 0-2l-2-2q-1-1-2 0L5 15z",
  bookmark: "M6 3h12v18l-6-4-6 4zM9 7h6",
  settings:
    "M3 7h3m4 0h11M3 17h11m4 0h3M10 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M18 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  shield: "M12 2L3.5 5v6q0 7 8.5 11 8.5-4 8.5-11V5zM8.5 12l2.5 2.5 5-5",
  moon: "M20.8 14A9 9 0 0 1 10 3.2 9 9 0 1 0 20.8 14Z",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1",
  upload: "M12 16V3M6 9l6-6 6 6M3 15v4q0 2 2 2h14q2 0 2-2v-4",
  translate: "M3 5h12M9 2v3M13 5Q11 14 3 17M5 9q2 4 6 6m1 6 5-12 5 12m-8-4h6",
  compare: "M12 2v20M9 5H3v14h6M15 5h6v14h-6",
  arrow: "M4 12h16m-6-6 6 6-6 6",
};

export function Icon({ name, size = 16 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
