-- CreateIndex
CREATE INDEX `community_post_date_created_id_idx` ON `community_post`(`date_created`, `id`);

-- CreateIndex
CREATE INDEX `community_post_vote_count_id_idx` ON `community_post`(`vote_count`, `id`);
