-- AlterTable
ALTER TABLE `community_action_budget` DROP PRIMARY KEY,
    MODIFY `action` ENUM('HANDLE_CLAIM', 'POST_CREATE', 'COMMENT_CREATE', 'VOTE', 'SAVE', 'REPORT_CREATE', 'CONTENT_EDIT', 'CONTENT_DELETE', 'SEARCH', 'HANDLE_SUGGEST') NOT NULL,
    ADD PRIMARY KEY (`user_id`, `action`, `window_start`);

