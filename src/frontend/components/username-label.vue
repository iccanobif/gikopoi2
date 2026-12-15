<script setup lang="ts">
import { inject, computed } from "vue"
import type { Ref } from "vue"

import type { IgnoredUserIds } from "../types"
import { RoomSession } from "../room-session"

const fallbackUserName = "N/A"

const props = defineProps<{
    userId: string,
    userName?: string,
    roomSession: RoomSession
}>()

const ignoredUserIds = inject("ignoredUserIds") as Ref<IgnoredUserIds>

const userName = computed(() =>
{
    if (ignoredUserIds.value.has(props.userId)) return fallbackUserName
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
