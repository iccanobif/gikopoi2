<script setup lang="ts">
import { computed } from "vue"

import { RoomSession } from "../room-session"

const fallbackUserName = "N/A"

const props = defineProps<{
    userId: string,
    userName?: string,
    ignoredUserIds: Set<string>,
    roomSession: RoomSession
}>()

const userName = computed(() =>
{
    if (props.ignoredUserIds.has(props.userId)) return fallbackUserName
    return props.userName
        ?? props.roomSession.getUser(props.userId)?.name
        ?? fallbackUserName
})

const isHighlighted = computed(() =>
    !!props.userId && props.userId == props.roomSession.state.highlightedUserId)
</script>

<template>
    <span class="username"
        :class="{'highlighted-username': isHighlighted}"
        @click="props.roomSession.highlightUser(props.userId, userName)">{{ userName }}</span>
</template>
