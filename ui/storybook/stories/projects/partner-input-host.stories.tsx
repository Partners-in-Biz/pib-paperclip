import { useMemo } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { IssuePartnerComment, ProjectPartnerTaskRequestView } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { PartnerCommentList } from "@/components/PartnerCommentList";
import { PartnerProposalsList } from "@/components/PartnerProposalsList";

const COMPANY = "company-storybook";
const PROJECT = "project-storybook";
const ISSUE = "issue-storybook";
const LONG_NAME = "Northwind Traders Holdings International Partner Collaboration Group (Pty) Ltd";
const LONG_WORD = "https://example.invalid/" + "a".repeat(140);

const comments: IssuePartnerComment[] = [
  {
    id: "k1", issueId: ISSUE, partnerCompanyId: "p1", partnerCompanyName: LONG_NAME, authorDisplayName: "Pat Example-Longsurname the Third",
    body: `Please check ![x](https://example.invalid/p.png) and [this link](https://example.invalid/a) **not bold**\n${LONG_WORD}\n` + "Long body line. ".repeat(40),
    createdAt: "2026-12-01T10:00:00Z",
  },
  { id: "k2", issueId: ISSUE, partnerCompanyId: "p2", partnerCompanyName: "Acme", authorDisplayName: "Sam", body: "Short note.", createdAt: "2026-12-02T10:00:00Z" },
];

const proposals: ProjectPartnerTaskRequestView[] = Array.from({ length: 8 }, (_, i) => ({
  id: `r${i}`, projectId: PROJECT, shareId: "s1", partnerCompanyId: "p1",
  partnerCompanyName: i % 2 ? LONG_NAME : "Acme",
  authorDisplayName: "Pat Example-Longsurname the Third",
  title: i === 0 ? `Fix [it](https://example.invalid/t "hidden title") ${LONG_WORD}` : `Proposal number ${i + 1} with a reasonably long title`,
  description: i === 0 ? `a <!-- hidden comment --> b\n${LONG_WORD}\n` + "Detail. ".repeat(60) : "Plain description.",
  priority: "medium", status: "pending", createdAt: "2026-12-03T10:00:00Z", decidedAt: null, acceptedIssueId: null,
}));

function Frame({ children }: { children: React.ReactNode }) {
  const client = useMemo(() => {
    const c = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false, refetchOnWindowFocus: false } } });
    c.setQueryData(queryKeys.auth.session, { session: { userId: "u1" }, user: { id: "u1" }, memberRestrictions: [] });
    c.setQueryData(queryKeys.access.currentBoardAccess, { memberships: [{ companyId: COMPANY, status: "active", membershipRole: "owner" }] });
    c.setQueryData(queryKeys.projects.partnerShares(COMPANY, PROJECT), { shares: [{ status: "active" }], candidates: [], markedShared: { tasks: 0, comments: 0 } });
    c.setQueryData(queryKeys.issues.partnerComments(ISSUE), comments);
    c.setQueryData(queryKeys.projects.partnerProposals(COMPANY, PROJECT), proposals);
    return c;
  }, []);
  return (
    <QueryClientProvider client={client}>
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4">{children}</div>
    </QueryClientProvider>
  );
}

const meta = { id: "partner-input-host-side", title: "Projects and execution/Projects and repositories/Workspaces/Partner comments and proposals", parameters: { layout: "fullscreen",
    paperclip: {
      "implementation": "production",
      "boundary": "fixtures",
      "capabilities": ["projects/task-context"]
    },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const Comments: Story = { render: () => <Frame><PartnerCommentList companyId={COMPANY} issueId={ISSUE} /></Frame> };
export const Proposals: Story = { render: () => <Frame><PartnerProposalsList companyId={COMPANY} projectId={PROJECT} /></Frame> };
export const AcceptDialogOpen: Story = {
  render: () => <Frame><PartnerProposalsList companyId={COMPANY} projectId={PROJECT} /></Frame>,
  play: async ({ canvasElement }) => {
    (canvasElement.querySelector('[data-testid="partner-proposal"] button') as HTMLButtonElement | null)?.click();
  },
};
