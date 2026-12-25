import type { Gql } from './linear-api.ts';
import { counted } from './state-files.ts';

type Done = { success: boolean };

export const issueUpdate = counted(
  'issueUpdate',
  async function issueUpdate(gql: Gql, id: string, input: { stateId?: string; assigneeId?: string | null }) {
    const { issueUpdate } = await gql<{ issueUpdate: Done }>(
      'mutation Update($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }',
      { id, input },
    );
    return issueUpdate.success;
  },
);

export const commentCreate = counted(
  'commentCreate',
  async function commentCreate(gql: Gql, input: { issueId: string; body: string; parentId?: string }) {
    const { commentCreate } = await gql<{ commentCreate: Done }>(
      'mutation Comment($input: CommentCreateInput!) { commentCreate(input: $input) { success } }',
      { input },
    );
    return commentCreate.success;
  },
);

export const commentUpdate = counted(
  'commentUpdate',
  async function commentUpdate(gql: Gql, id: string, input: { body: string }) {
    await gql(
      'mutation EditComment($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success } }',
      { id, input },
    );
  },
);

export const reactionCreate = counted(
  'reactionCreate',
  async function reactionCreate(gql: Gql, input: { commentId: string; emoji: string }) {
    await gql('mutation React($input: ReactionCreateInput!) { reactionCreate(input: $input) { success } }', { input });
  },
);

export const issueCreate = counted(
  'issueCreate',
  async function issueCreate(
    gql: Gql,
    input: {
      teamId: string;
      stateId: string;
      delegateId: string;
      labelIds: string[];
      title: string;
      description: string;
    },
  ) {
    const { issueCreate } = await gql<{ issueCreate: Done }>(
      'mutation Create($input: IssueCreateInput!) { issueCreate(input: $input) { success } }',
      { input },
    );
    return issueCreate.success;
  },
);
