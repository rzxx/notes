import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";
import { useMoveNote } from "@/lib/hooks/mutations/useMoveNote";
import { useTreeStore } from "@/lib/stores/tree";

// Use a real Query mutation (including callbacks) without mounting React.
vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-query")>();
  const client = new actual.QueryClient();
  return {
    ...actual,
    useQueryClient: () => client,
    useMutation: (
      options: import("@tanstack/react-query").UseMutationOptions<unknown, Error, unknown, unknown>,
    ) => ({
      mutateAsync: (variables: unknown) =>
        client.getMutationCache().build(client, options).execute(variables),
    }),
  };
});

vi.mock("@/lib/auth/client", () => ({
  authHeaders: () => ({ "content-type": "application/json" }),
  useAuthToken: () => ({ token: null }),
}));

type History = {
  size: number;
  moves: { from: number; to: number; accepted: boolean }[];
};

const law = "settled sibling order";
const ids = (size: number) => Array.from({ length: size }, (_, i) => String.fromCharCode(65 + i));
const histories = fc.record({
  size: fc.integer({ min: 2, max: 6 }),
  moves: fc.array(
    fc.record({
      from: fc.integer({ min: 0, max: 29 }),
      to: fc.integer({ min: 0, max: 29 }),
      accepted: fc.boolean(),
    }),
    { minLength: 1, maxLength: 12 },
  ),
});

oracleProperty<History, string[][]>({
  id: "tree/root-drag-rollback",
  law: {
    statement:
      "An accepted root reorder changes sibling order; a rejected one leaves it unchanged.",
    authority: "Proposed interaction contract: a failed save rolls back the optimistic drag.",
    limits: "Loaded root notes and serial moves only; no refetch, nested moves, or browser DnD.",
  },
  owns: ["src/lib/hooks/mutations/useMoveNote.ts#useMoveNote"],
  histories: {
    arbitrary: histories,
    runs: 100,
    fixedSeeds: [142],
    fixed: [
      {
        name: "rejected drop before B leaves A before B",
        history: { size: 2, moves: [{ from: 0, to: 0, accepted: false }] },
      },
    ],
  },
  calibrations: [
    {
      name: "reject append-on-rollback",
      law,
      history: { fixed: "rejected drop before B leaves A before B" },
      corrupt: (trace) => trace.map((item) => ({ ...item, value: ["B", "A"] })),
    },
  ],

  // Reference model: a plain ordered list. No ranks, Zustand, or mutation callbacks.
  model: ({ size, moves }) => {
    const order = ids(size);
    return moves.map(({ from, to, accepted }) => {
      if (accepted) {
        const [id] = order.splice(from % size, 1);
        order.splice(to % size, 0, id!);
      }
      return [...order];
    });
  },

  driver: async ({ size, moves }, observe) => {
    useTreeStore.setState(useTreeStore.getInitialState(), true);
    useTreeStore.getState().upsertNodes(
      null,
      ids(size).map((id) => ({
        id,
        parentId: null,
        title: id,
        rank: id,
        hasChildren: false,
        createdAt: "2026-01-01T00:00:00.000Z",
      })),
      { hasMore: false, nextCursor: null },
    );
    let accepted = false;
    vi.stubGlobal("fetch", async () =>
      accepted
        ? Response.json({ ok: true, moved: true })
        : Response.json({ error: "simulated failure" }, { status: 500 }),
    );
    try {
      // React's hook entry points are replaced above; this runs Query's core mutation.
      // eslint-disable-next-line react-hooks/rules-of-hooks
      const mutation = useMoveNote();
      for (const [step, move] of moves.entries()) {
        const { rootIds, moveNodeWithSnapshot } = useTreeStore.getState();
        const noteId = rootIds[move.from % size]!;
        const remaining = rootIds.filter((id) => id !== noteId);
        const beforeId = remaining[move.to % size] ?? null;
        accepted = move.accepted;

        // Same contract as TreeScrollableContent: the drag has already
        // updated the store before useMoveNote is called.
        const snapshot = moveNodeWithSnapshot(noteId, null, { beforeId });
        await mutation
          .mutateAsync({
            noteId,
            newParentId: null,
            previousParentId: null,
            beforeId,
            optimistic: false,
            snapshot,
          })
          .then(
            () => {
              if (!accepted) throw new Error("The simulated server rejection was not observed.");
            },
            (error: unknown) => {
              if (
                accepted ||
                typeof error !== "object" ||
                error === null ||
                !("code" in error) ||
                error.code !== "RESPONSE_PARSE_ERROR" ||
                !("status" in error) ||
                error.status !== 500
              ) {
                throw error;
              }
            },
          );
        observe(`move ${step + 1}`, [...useTreeStore.getState().rootIds]);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  },

  check: (_history, trace, expected) => {
    for (const [step, observation] of trace.entries()) {
      const mismatch = differs(observation.checkpoint, law, observation.value, expected[step]);
      if (mismatch) return mismatch;
    }
    return pass;
  },
});
