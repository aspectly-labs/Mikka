package worker

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"
)

func TestModelsReadsOnlyBoundOwnerCatalogue(t *testing.T) {
	for _, provider := range []string{"codex", "claude"} {
		t.Run(provider, func(t *testing.T) {
			w, _, _ := fixtureWorker(t, provider)
			initial := mustAcquire(t, w)
			requests := 0
			w.ModelsClient = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				requests++
				if r.Method != "GET" || !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
					t.Fatal("missing read authorization")
				}
				body := `{"models":[{"slug":"account-model","display_name":" Account model ","visibility":"list","supports_search_tool":true,"secret":"must-not-leak","service_tiers":[{"id":"priority","description":"tier-private"}],"additional_speed_tiers":["fast"],"available_access_programs":{"cyber":["standard","daybreak_blue"],"daybreak_availability":"available"}},{"slug":"account-model","display_name":"Duplicate"},{"slug":"hidden-model","visibility":"hide"},{"slug":"bad id"},{"slug":"legacy-model","display_name":"Legacy model","additional_speed_tiers":["fast"]},{"slug":"no-priority","display_name":"","service_tiers":[]}]}`
				if provider == "claude" {
					if r.URL.Host != "api.anthropic.com" || r.URL.Path != "/v1/models" || r.Header.Get("anthropic-beta") == "" {
						t.Fatal("wrong Claude endpoint")
					}
					body = `{"data":[{"id":"account-model","display_name":"Account model","capabilities":{"server_tools":{"web_search":{"supported":true}}},"secret":"must-not-leak","service_tiers":[{"id":"priority"}],"additional_speed_tiers":["fast"]},{"id":"account-model","display_name":"Duplicate"},{"id":"bad id"}]}`
				} else if r.URL.Host != "chatgpt.com" || r.URL.Path != "/backend-api/codex/models" || r.URL.Query().Get("client_version") != "0.167.0" {
					t.Fatal("wrong Codex endpoint")
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
			})}
			if _, err := w.Models(context.Background(), initial.Revision); err != ErrUnsupported {
				t.Fatal("bound execution could enumerate owner catalogue")
			}
			w.Use = nil
			models, err := w.Models(context.Background(), initial.Revision)
			wantCount := 1
			if provider == "codex" {
				wantCount = 3
			}
			if err != nil || len(models) != wantCount || models[0].ID != "account-model" || models[0].Name != "Account model" {
				t.Fatalf("catalogue projection failed: %v %v", models, err)
			}
			if models[0].WebSearchSupported == nil || !*models[0].WebSearchSupported {
				t.Fatal("the account did not retain its advertised search capability")
			}
			if provider == "codex" {
				if models[0].PrioritySupported == nil || !*models[0].PrioritySupported {
					t.Fatal("advertised Codex priority was not projected")
				}
				if !reflect.DeepEqual(models[0].Daybreak, []string{"blue"}) || models[1].Daybreak != nil {
					t.Fatalf("Daybreak tiers were not projected from the catalogue: %v %v", models[0].Daybreak, models[1].Daybreak)
				}
				if models[1].ID != "legacy-model" || models[1].PrioritySupported != nil {
					t.Fatal("legacy speed tiers became proof of priority")
				}
				if models[2].ID != "no-priority" || models[2].Name != "no-priority" || models[2].PrioritySupported == nil || *models[2].PrioritySupported {
					t.Fatal("name sanitization lost explicit priority absence")
				}
				if models[0].UltrafastSupported == nil || *models[0].UltrafastSupported {
					t.Fatal("unadvertised Codex ultrafast became true")
				}
				if models[1].UltrafastSupported != nil {
					t.Fatal("missing service_tiers became known ultrafast capability")
				}
			} else if models[0].PrioritySupported != nil || models[0].UltrafastSupported != nil {
				t.Fatal("Claude acquired a Codex priority capability")
			}
			raw, _ := json.Marshal(models)
			for _, field := range []string{"must-not-leak", "tier-private", "service_tiers", "additional_speed_tiers"} {
				if bytes.Contains(raw, []byte(field)) {
					t.Fatal("raw provider field crossed worker boundary")
				}
			}
			if _, err := w.Models(context.Background(), initial.Revision+1); err == nil {
				t.Fatal("stale catalogue accepted")
			}
			w.ExecutionOnly = true
			if _, err := w.Models(context.Background(), initial.Revision); err != ErrUnsupported {
				t.Fatal("execution child read catalogue")
			}
			if requests != 1 {
				t.Fatal("refused requests reached provider")
			}
		})
	}
}

func TestModelsRefusesProviderErrorsAndPaginates(t *testing.T) {
	w, _, _ := fixtureWorker(t, "claude")
	initial := mustAcquire(t, w)
	w.Use = nil
	requests := 0
	w.ModelsClient = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		requests++
		body := `{"data":[{"id":"first-model","display_name":"First"}],"has_more":true,"last_id":"first-model"}`
		if requests == 2 {
			if r.URL.Query().Get("after_id") != "first-model" {
				t.Fatal("pagination cursor lost")
			}
			body = `{"data":[{"id":"second-model","display_name":"Second"}],"has_more":false}`
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
	})}
	models, err := w.Models(context.Background(), initial.Revision)
	if err != nil || len(models) != 2 || requests != 2 {
		t.Fatal("pagination failed", err)
	}
	for _, body := range []string{`{"error":"provider-secret"}`, `not-json`, `{"data":[],,}`, strings.Repeat("x", 1048577)} {
		w.ModelsClient = &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
		})}
		if _, err := w.Models(context.Background(), initial.Revision); err != ErrProvider {
			t.Fatal("malformed provider body accepted")
		}
	}
	w.ModelsClient = &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 403, Body: io.NopCloser(strings.NewReader("provider-secret")), Header: make(http.Header)}, nil
	})}
	if _, err := w.Models(context.Background(), initial.Revision); err != ErrProvider {
		t.Fatal("provider rejection accepted")
	}
}

func TestModelsDisconnectWinsProviderRead(t *testing.T) {
	w, _, _ := fixtureWorker(t, "codex")
	initial := mustAcquire(t, w)
	w.Use = nil
	w.ModelsClient = &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		if _, err := w.Repo.DB.Exec(`UPDATE byos_connections SET state='disconnected' WHERE id=$1`, w.Scope.ConnectionID); err != nil {
			t.Fatal(err)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"models":[{"slug":"model","display_name":"Model","service_tiers":[{"id":"priority"}]}]}`)), Header: make(http.Header)}, nil
	})}
	if _, err := w.Models(context.Background(), initial.Revision); err != ErrUnavailable {
		t.Fatal("disconnect did not revoke catalogue read")
	}
}

func TestModelOptionPriorityJSON(t *testing.T) {
	for _, tc := range []struct {
		name    string
		raw     string
		want    string
		invalid bool
	}{
		{"missing", `{"id":"fixture-model","name":"Fixture model"}`, `{"id":"fixture-model","name":"Fixture model"}`, false},
		{"advertised", `{"id":"fixture-model","name":"Fixture model","prioritySupported":true}`, `{"id":"fixture-model","name":"Fixture model","prioritySupported":true}`, false},
		{"not advertised", `{"id":"fixture-model","name":"Fixture model","prioritySupported":false}`, `{"id":"fixture-model","name":"Fixture model","prioritySupported":false}`, false},
		{"unknown", `{"id":"fixture-model","name":"Fixture model","prioritySupported":null}`, `{"id":"fixture-model","name":"Fixture model"}`, false},
		{"not a boolean", `{"id":"fixture-model","name":"Fixture model","prioritySupported":"true"}`, "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var option ModelOption
			err := json.Unmarshal([]byte(tc.raw), &option)
			if tc.invalid {
				if err == nil {
					t.Fatal("non-boolean priority capability accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			raw, err := json.Marshal(option)
			if err != nil || string(raw) != tc.want {
				t.Fatalf("capability wire projection = %s, %v; want %s", raw, err, tc.want)
			}
		})
	}
}

func TestModelsProjectProviderCapabilities(t *testing.T) {
	yes, no := true, false
	for _, tc := range []struct {
		provider string
		body     string
		want     []ModelOption
	}{
		{
			provider: "codex",
			body: `{"models":[
				{"slug":"empty","service_tiers":[]},
				{"slug":"standard","service_tiers":[{"id":"standard"},{"id":"fast"}]},
				{"slug":"priority","service_tiers":[{"id":"standard"},{"id":"priority"},{"id":"flex"}]},
				{"slug":"ultrafast","service_tiers":[{"id":"ultrafast"}]},
				{"slug":"both","service_tiers":[{"id":"priority"},{"id":"ultrafast"}]},
				{"slug":"case","service_tiers":[{"id":"Priority"},{"id":"Ultrafast"}]},
				{"slug":"spaces","service_tiers":[{"id":" priority "},{"id":" ultrafast "}]},
				{"slug":"null","service_tiers":null},
				{"slug":"string","service_tiers":"priority"},
				{"slug":"object","service_tiers":{"id":"priority"}},
				{"slug":"boolean","service_tiers":true},
				{"slug":"string-entry","service_tiers":["priority"]},
				{"slug":"wrong-key","service_tiers":[{"ID":"priority"}]},
				{"slug":"null-id","service_tiers":[{"id":null}]},
				{"slug":"number-id","service_tiers":[{"id":1}]},
				{"slug":"empty-id","service_tiers":[{"id":""}]},
				{"slug":"bad-first","service_tiers":[{"name":"priority"},{"id":"priority"}]},
				{"slug":"bad-last","service_tiers":[{"id":"priority"},{"id":"ultrafast"},null],
				 "supported_reasoning_levels":["high"],"default_reasoning_level":"high","supports_search_tool":true}
			]}`,
			want: []ModelOption{
				{ID: "empty", PrioritySupported: &no, UltrafastSupported: &no},
				{ID: "standard", PrioritySupported: &no, UltrafastSupported: &no},
				{ID: "priority", PrioritySupported: &yes, UltrafastSupported: &no},
				{ID: "ultrafast", PrioritySupported: &no, UltrafastSupported: &yes},
				{ID: "both", PrioritySupported: &yes, UltrafastSupported: &yes},
				{ID: "case", PrioritySupported: &no, UltrafastSupported: &no},
				{ID: "spaces", PrioritySupported: &no, UltrafastSupported: &no},
				{ID: "null"}, {ID: "string"}, {ID: "object"}, {ID: "boolean"},
				{ID: "string-entry"}, {ID: "wrong-key"}, {ID: "null-id"}, {ID: "number-id"},
				{ID: "empty-id"}, {ID: "bad-first"},
				{ID: "bad-last", Efforts: []string{"high"}, DefaultEffort: "high", WebSearchSupported: &yes},
			},
		},
		{
			provider: "claude",
			body: `{"data":[
				{"id":"missing"},
				{"id":"empty","capabilities":{}},
				{"id":"explicit","supports_fast_mode":true,"capabilities":false},
				{"id":"override","supports_fast_mode":false,"capabilities":{"fast_mode":{"supported":true},"effort":{"supported":false}}},
				{"id":"fast","capabilities":{"fast_mode":{"supported":true}}},
				{"id":"bad-fast","capabilities":{
					"fast_mode":{"supported":"yes"},"server_tools":{"web_search":{"supported":true}},
					"effort":{"max":{"supported":true},"low":{"supported":true}}}},
				{"id":"bad-search","capabilities":{
					"fast_mode":{"supported":false},"server_tools":{"web_search":{"supported":1}},
					"effort":{"supported":true,"high":{"supported":true},"low":{"supported":true},
						"xhigh":{"supported":false},"max":{"supported":true},"medium":{"supported":true}}}},
				{"id":"bad-effort","capabilities":{
					"fast_mode":{"supported":true},"server_tools":{"web_search":{"supported":false}},"effort":[]}},
				{"id":"bad-level","capabilities":{"effort":{"low":{}}}},
				{"id":"empty-effort","capabilities":{"effort":{}}}
			]}`,
			want: []ModelOption{
				{ID: "missing"}, {ID: "empty"},
				{ID: "explicit", FastSupported: &yes},
				{ID: "override", FastSupported: &no, Efforts: []string{}},
				{ID: "fast", FastSupported: &yes},
				{ID: "bad-fast", WebSearchSupported: &yes, Efforts: []string{"low", "max"}},
				{ID: "bad-search", FastSupported: &no, Efforts: []string{"low", "medium", "high", "max"}},
				{ID: "bad-effort", FastSupported: &yes, WebSearchSupported: &no},
				{ID: "bad-level"}, {ID: "empty-effort"},
			},
		},
	} {
		t.Run(tc.provider, func(t *testing.T) {
			w, _, _ := fixtureWorker(t, tc.provider)
			initial := mustAcquire(t, w)
			w.Use = nil
			w.ModelsClient = &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(tc.body))}, nil
			})}
			models, err := w.Models(context.Background(), initial.Revision)
			if err != nil || len(models) != len(tc.want) {
				t.Fatalf("got %d models, %v; want %d", len(models), err, len(tc.want))
			}
			for i, want := range tc.want {
				want.Name = want.ID
				got := models[i]
				if !reflect.DeepEqual(got, want) {
					actual, _ := json.Marshal(got)
					expected, _ := json.Marshal(want)
					t.Errorf("got %s (efforts %#v), want %s (efforts %#v)", actual, got.Efforts, expected, want.Efforts)
				}
			}
		})
	}
}
