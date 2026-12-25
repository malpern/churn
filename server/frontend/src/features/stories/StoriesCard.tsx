import { useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { deleteStory, fetchStories, saveStory } from "@/api/client";
import type { StoryFile } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { FieldError } from "@/components/ui/field";
import { storyHash } from "@/hooks/use-hash-route";

import { storyIdFor } from "./story-text";

/** Add and remove the household's stories. Each is one JSON file. */
export function StoriesCard() {
  const queryClient = useQueryClient();
  const picker = useRef<HTMLInputElement>(null);
  const { data } = useQuery({ queryKey: ["stories"], queryFn: fetchStories, staleTime: 10 * 60_000 });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["stories"] });
    void queryClient.invalidateQueries({ queryKey: ["story"] });
  };
  const add = useMutation({
    mutationFn: async (file: File) => {
      const id = storyIdFor(file.name);
      if (!id) throw new Error("Give the file a name with letters or numbers in it.");
      let story: StoryFile;
      try {
        story = JSON.parse(await file.text()) as StoryFile;
      } catch {
        throw new Error(`${file.name} isn’t a story file.`);
      }
      await saveStory(id, story);
    },
    onSuccess: () => {
      refresh();
      toast.success("Story added");
    },
  });
  const remove = useMutation({
    mutationFn: deleteStory,
    onSuccess: () => {
      refresh();
      toast.success("Story removed");
    },
    onError: () => toast.error("Could not remove the story"),
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Stories</CardTitle>
        <CardDescription className="max-w-prose">
          Long reads with pictures and movies in them, on Find Something New for everyone here.
          The ones you add stay on this server. Adding a file with the same name replaces the story.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {data && data.stories.length > 0 ? (
          <ul className="flex flex-col divide-y">
            {data.stories.map((story) => (
              <li key={story.id} className="flex items-center justify-between gap-4 py-2">
                <a href={storyHash(story.id)} className="min-w-0 text-sm underline-offset-4 hover:underline">{story.title}</a>
                {story.builtIn ? (
                  <span className="text-sm text-muted-foreground">Comes with Churn</span>
                ) : <Button
                  variant="outline"
                  size="sm"
                  aria-label={`Remove ${story.title}`}
                  disabled={remove.isPending}
                  onClick={() => {
                    if (window.confirm(`Remove “${story.title}” for everyone?`)) remove.mutate(story.id);
                  }}
                >
                  Remove
                </Button>}
              </li>
            ))}
          </ul>
        ) : null}
        <input
          ref={picker}
          type="file"
          accept=".json,application/json"
          aria-label="Story file"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) add.mutate(file);
          }}
        />
        {add.error ? <FieldError>{add.error.message}</FieldError> : null}
        <div>
          <Button variant="outline" disabled={add.isPending} onClick={() => picker.current?.click()}>
            {add.isPending ? "Adding…" : "Add a story"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
